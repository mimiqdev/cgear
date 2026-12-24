import { expect, open, test } from "nsh/test";

import { filesContextStorageKey } from "./filesSelection";

const LONG_SEARCH_PATH =
  "packages/workspace-browser/src/features/deeply/nested/component/ExtremelyLongFileNameThatShouldRemainReadableInNarrowPanels.tsx";

async function openFilesFixture(storage?: Record<string, string>, width = 1000) {
  const app = await open("./filesTab.fixture.tsx", {
    platform: "linux",
    width,
    height: 900,
    ...(storage !== undefined ? { storage } : {}),
  });
  await app.waitFor("id:fix-init");
  await app.press("id:fix-init");
  await app.waitUntil(() =>
    app.texts().some((text) => text.includes("ready:yes:env-a:t-1")),
  );
  await app.waitFor("id:files-entry-README.md");
  return app;
}

test("highlights content match ranges, navigates results by keyboard, jumps to line, and clears with Escape", async () => {
  const app = await openFilesFixture();
  try {
    await app.press("id:files-search-mode-content");
    await app.type("id:files-search-input", "needle");
    await app.submit("id:files-search-input");
    await app.waitFor("id:files-search-result-src/app.ts:2");
    await app.waitFor("id:files-search-result-README.md:2");

    expect(
      app
        .texts()
        .some(
          (text) =>
            text.startsWith("search|env-a|t-1|needle|") &&
            text.includes(
              '{"caseSensitive":false,"wholeWord":false,"regex":false}',
            ),
        ),
    ).toBe(true);
    expect(
      app.spanStyle("id:files-search-highlight-0-0").backgroundColor,
    ).toBeTruthy();
    expect(
      app.spanStyle("id:files-search-highlight-0-2").backgroundColor,
    ).toBeTruthy();
    expect(app.texts().some((text) => text.includes("2 matches in 2 files"))).toBe(true);

    // ArrowDown selects the second result and Enter opens it at its match line.
    await app.keyboard.press("down");
    await app.keyboard.press("enter");
    await app.waitUntil(
      () => app.value("id:files-editor") === "# Readme\nneedle in docs\n",
    );
    expect(app.accessibility("id:files-editor")?.label).toContain(
      "README.md, line 2",
    );
    expect(
      app.texts().some((text) => text.includes("read|env-a|t-1|README.md")),
    ).toBe(true);

    // Pressing a result opens the emoji preview's match line directly.
    await app.press("id:files-search-result-src/app.ts:2");
    await app.waitUntil(
      () => app.value("id:files-editor")?.includes("needle 😀 needle") === true,
    );
    expect(app.accessibility("id:files-editor")?.label).toContain(
      "src/app.ts, line 2",
    );
    // The target line is selected in the editor, so typing replaces that line.
    await app.keyboard.press("shift+a");
    await app.waitUntil(
      () =>
        app.value("id:files-editor") ===
        "const first = 1;\nA\nconst third = 3;\n",
    );

    // Escape clears the search and returns to the workspace tree.
    await app.type("id:files-search-input", "");
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.value("id:files-search-input") === "");
    await app.waitFor("id:files-search-result-src/app.ts:2", { state: "gone" });
    expect(app.shows("id:files-entry-README.md")).toBe(true);
  } finally {
    app.dispose();
  }
});

test("wires content options, truncation, ignored files, and entry results", async () => {
  const app = await openFilesFixture();
  try {
    // Content options are sent to the real search call and the result flag shows truncation.
    await app.press("id:files-search-mode-content");
    await app.type("id:files-search-input", "truncated");
    await app.submit("id:files-search-input");
    await app.waitFor("id:files-search-result-src/util.ts:1");
    await app.waitFor("id:files-search-truncated");
    expect(
      app.texts().some((text) => text.includes("Showing first matches")),
    ).toBe(true);

    for (const [testID, expected] of [
      ["files-search-case", '"caseSensitive":true'],
      ["files-search-word", '"wholeWord":true'],
      ["files-search-regex", '"regex":true'],
    ] as const) {
      await app.press(`id:${testID}`);
      await app.waitUntil(() =>
        app.texts().some((text) => text.includes(expected)),
      );
    }
    expect(
      app
        .texts()
        .some(
          (text) =>
            text.startsWith("search|env-a|t-1|truncated|") &&
            text.includes(
              '{"caseSensitive":true,"wholeWord":true,"regex":true}',
            ),
        ),
    ).toBe(true);

    // File-name search uses the entry endpoint and a directory result reveals the tree.
    await app.clear("id:files-search-input");
    await app.press("id:files-search-mode-files");
    await app.type("id:files-search-input", "src");
    await app.submit("id:files-search-input");
    await app.waitFor("id:files-entry-result-src");
    expect(
      app.texts().some((text) => text.includes("entries|env-a|t-1|src|80")),
    ).toBe(true);
    await app.press("id:files-entry-result-src");
    await app.waitFor("id:files-entry-src/app.ts");
    expect(app.value("id:files-search-input")).toBe("");

    // Ignored mode lists all ignored files with byte lengths and truncation, then filters.
    await app.press("id:files-search-mode-ignored");
    await app.waitFor("id:files-ignored-result-dist/bundle.js");
    await app.waitFor("id:files-ignored-result-.env.local");
    expect(
      app.texts().some((text) => text.includes("ignored|env-a|t-1||200")),
    ).toBe(true);
    expect(app.texts().some((text) => text.includes("1.5 KB"))).toBe(true);
    expect(app.texts().some((text) => text.includes("20 B"))).toBe(true);
    await app.waitFor("id:files-search-truncated");
    expect(
      app.texts().some((text) => text.includes("Showing first ignored files")),
    ).toBe(true);

    await app.type("id:files-search-input", "bundle");
    await app.submit("id:files-search-input");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("ignored|env-a|t-1|bundle|200")),
    );
    await app.waitFor("id:files-ignored-result-.env.local", { state: "gone" });
    await app.waitFor("id:files-ignored-result-dist/bundle.js");
    expect(app.shows("id:files-search-truncated")).toBe(false);
    await app.press("id:files-ignored-result-dist/bundle.js");
    await app.waitUntil(
      () => app.value("id:files-editor") === "console.log('ignored');\n",
    );
  } finally {
    app.dispose();
  }
});

test("shows search errors, keeps current results on refresh failure, and retries", async () => {
  const app = await openFilesFixture();
  try {
    await app.press("id:files-search-mode-content");
    await app.type("id:files-search-input", "needle");
    await app.submit("id:files-search-input");
    await app.waitFor("id:files-search-result-src/app.ts:2");

    await app.press("id:fix-fail-search");
    await app.press("id:files-search-submit");
    await app.waitFor("id:files-search-error");
    expect(
      app.texts().some((text) => text.includes("search service unavailable")),
    ).toBe(true);
    // Same-query refresh failure keeps the previous matches available.
    expect(app.shows("id:files-search-result-src/app.ts:2")).toBe(true);

    await app.press("id:files-search-retry");
    await app.waitFor("id:files-search-error", { state: "gone" });
    expect(app.shows("id:files-search-result-src/app.ts:2")).toBe(true);

    // A failing different query clears stale results until retry succeeds.
    await app.clear("id:files-search-input");
    await app.press("id:fix-fail-search");
    await app.type("id:files-search-input", "needle");
    await app.submit("id:files-search-input");
    await app.waitFor("id:files-search-error");
    expect(app.shows("id:files-search-result-src/app.ts:2")).toBe(false);
    await app.press("id:files-search-retry");
    await app.waitFor("id:files-search-result-src/app.ts:2");
    await app.waitFor("id:files-search-error", { state: "gone" });
  } finally {
    app.dispose();
  }
});

test("switches threads and environments without leaking searches, errors, or stale results", async () => {
  const app = await openFilesFixture();
  try {
    await app.press("id:files-search-mode-content");
    await app.press("id:fix-hold-search");
    await app.type("id:files-search-input", "needle");
    await app.submit("id:files-search-input");
    await app.waitUntil(() => app.texts().some((text) => text === "held:1"));

    await app.press("id:fix-select-a2");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("ready:yes:env-a:t-2")),
    );
    await app.waitFor("id:files-entry-thread2.ts");
    expect(app.value("id:files-search-input")).toBe("");
    expect(app.shows("id:files-search-loading")).toBe(false);
    expect(
      app.texts().some((text) => text.includes("aborts:search|env-a|t-1")),
    ).toBe(true);

    await app.press("id:fix-release-ok");
    await app.wait(50);
    expect(app.shows("id:files-search-result-src/app.ts:2")).toBe(false);
    expect(app.shows("id:files-entry-thread2.ts")).toBe(true);

    // A stale failure from the old thread must not overwrite the new thread's result.
    await app.press("id:fix-select-a1");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("ready:yes:env-a:t-1")),
    );
    await app.waitFor("id:files-entry-README.md");
    await app.press("id:files-search-mode-content");
    await app.press("id:fix-hold-search");
    await app.type("id:files-search-input", "needle");
    await app.submit("id:files-search-input");
    await app.waitUntil(() => app.texts().some((text) => text === "held:1"));

    await app.press("id:fix-select-a2");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("ready:yes:env-a:t-2")),
    );
    await app.waitFor("id:files-entry-thread2.ts");
    await app.press("id:files-search-mode-content");
    await app.type("id:files-search-input", "needle");
    await app.submit("id:files-search-input");
    await app.waitFor("id:files-search-result-thread2.ts:2");

    await app.press("id:fix-release-error");
    await app.wait(50);
    expect(app.shows("id:files-search-error")).toBe(false);
    expect(app.shows("id:files-search-result-thread2.ts:2")).toBe(true);
    expect(app.shows("id:files-search-result-src/app.ts:2")).toBe(false);

    // Same thread id in another environment has its own context.
    await app.press("id:fix-select-a1");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("ready:yes:env-a:t-1")),
    );
    await app.waitFor("id:files-entry-README.md");
    await app.press("id:files-search-mode-content");
    await app.press("id:fix-hold-search");
    await app.type("id:files-search-input", "needle");
    await app.submit("id:files-search-input");
    await app.waitUntil(() => app.texts().some((text) => text === "held:1"));

    await app.press("id:fix-select-b1");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("ready:yes:env-b:t-1")),
    );
    await app.waitFor("id:files-entry-b.ts");
    expect(app.value("id:files-search-input")).toBe("");
    expect(
      app.texts().some((text) => text.includes("aborts:") && text.includes("search|env-a|t-1")),
    ).toBe(true);
    await app.press("id:fix-release-ok");
    expect(app.shows("id:files-search-result-src/app.ts:2")).toBe(false);
    expect(app.shows("id:files-entry-b.ts")).toBe(true);
  } finally {
    app.dispose();
  }
});

test("discards stale directory and file reads after thread or environment switches", async () => {
  const app = await openFilesFixture();
  try {
    await app.press("id:fix-hold-read");
    await app.press("id:files-entry-README.md");
    await app.waitUntil(() => app.texts().some((text) => text === "held:1"));
    await app.press("id:fix-select-b1");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("ready:yes:env-b:t-1")),
    );
    await app.waitFor("id:files-entry-b.ts");
    await app.press("id:fix-release-ok");
    expect(app.shows("id:files-editor")).toBe(false);
    expect(
      app.texts().some((text) => text.includes("aborts:") && text.includes("read|env-a|t-1")),
    ).toBe(true);

    // A held directory listing from an old context cannot populate the current tree.
    await app.press("id:fix-hold-list");
    await app.press("id:fix-select-a2");
    await app.waitUntil(() => app.texts().some((text) => text === "held:1"));
    await app.press("id:fix-select-b1");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("ready:yes:env-b:t-1")),
    );
    await app.waitFor("id:files-entry-b.ts");
    await app.press("id:fix-release-ok");
    expect(app.shows("id:files-entry-thread2.ts")).toBe(false);
    expect(app.shows("id:files-entry-README.md")).toBe(false);
    expect(app.shows("id:files-entry-b.ts")).toBe(true);
    expect(
      app.texts().some((text) => text.includes("aborts:") && text.includes("list|env-a|t-2")),
    ).toBe(true);
  } finally {
    app.dispose();
  }
});

test("truncated previews cannot be saved and the next complete file is editable", async () => {
  const app = await openFilesFixture();
  try {
    await app.press("id:files-entry-large.txt");
    await app.waitFor("id:files-preview-truncated");
    let blocked = false;
    try {
      await app.press("id:files-save");
    } catch (error) {
      blocked = String(error).includes("disabled");
    }
    expect(blocked).toBe(true);
    await app.press("id:files-entry-README.md");
    await app.waitUntil(() => !app.shows("id:files-preview-truncated"));
    await app.type("id:files-editor", "edit");
  } finally {
    app.dispose();
  }
});

test("each overwrite checks the last displayed disk revision", async () => {
  const app = await openFilesFixture();
  try {
    await app.press("id:files-entry-README.md");
    await app.waitFor("id:files-editor");
    await app.clear("id:files-editor");
    await app.type("id:files-editor", "local edits");
    await app.press("id:files-save");
    await app.waitUntil(() => app.texts().includes("external version 1"));
    await app.press("id:files-conflict-overwrite");
    await app.waitUntil(() => app.texts().includes("external version 2"));
    expect(app.texts().includes("save|revision-1")).toBe(true);
    await app.press("id:files-conflict-overwrite");
    await app.waitUntil(() => app.texts().includes("Saved README.md"));
    expect(app.texts().includes("save|revision-2")).toBe(true);
    expect(app.shows("id:files-conflict")).toBe(false);
  } finally {
    app.dispose();
  }
});

test("restores requested line references, selections, and focus across file switches", async () => {
  const app = await openFilesFixture();
  try {
    // A requested hash line reference selects the inclusive line range and focuses the editor.
    await app.press("id:fix-request-hash");
    await app.waitUntil(
      () =>
        app.value("id:files-editor") ===
        "const first = 1;\nneedle 😀 needle\nconst third = 3;\n",
    );
    expect(app.accessibility("id:files-editor")?.label).toContain(
      "src/app.ts, lines 2-3",
    );
    expect(
      app.texts().some((text) => text.includes("opened-request")),
    ).toBe(true);
    await app.keyboard.press("shift+a");
    await app.waitUntil(
      () => app.value("id:files-editor") === "const first = 1;\nA\n",
    );

    // A second reference restores a different file with its line selection.
    await app.press("id:fix-request-line");
    await app.waitUntil(
      () => app.value("id:files-editor") === "# Readme\nneedle in docs\n",
    );
    expect(app.accessibility("id:files-editor")?.label).toContain(
      "README.md, line 2",
    );

    // Switch away and back through the tree: both the draft and selection return,
    // and focus moves into the editor so keyboard input edits the restored range.

    await app.waitFor("id:files-entry-src/app.ts");
    await app.press("id:files-entry-src/app.ts");
    await app.waitUntil(
      () => app.value("id:files-editor") === "const first = 1;\nA\n",
    );
    expect(app.shows("id:files-draft-status")).toBe(true);
    await app.press("id:files-entry-README.md");
    await app.waitUntil(
      () => app.value("id:files-editor") === "# Readme\nneedle in docs\n",
    );
    expect(app.accessibility("id:files-editor")?.label).toContain(
      "README.md, line 2",
    );
    expect(app.shows("id:files-draft-restored")).toBe(false);
    await app.keyboard.press("shift+b");
    await app.waitUntil(
      () => app.value("id:files-editor") === "# Readme\nB",
    );

    // The edited app.ts draft is still intact and restores again on return.
    await app.press("id:files-entry-src/app.ts");
    await app.waitUntil(
      () => app.value("id:files-editor") === "const first = 1;\nA\n",
    );
  } finally {
    app.dispose();
  }
});

test("restores selections from draft file references and returns focus after quoting", async () => {
  const app = await openFilesFixture();
  try {
    await app.press("id:fix-seed-quote-draft");
    await app.waitFor("id:files-draft-reference-README.md:2-3");
    await app.press("id:files-draft-reference-README.md:2-3");
    await app.waitUntil(
      () => app.value("id:files-editor") === "# Readme\nneedle in docs\n",
    );
    expect(app.accessibility("id:files-editor")?.label).toContain(
      "README.md, line 2",
    );
    await app.keyboard.press("shift+a");
    await app.waitUntil(() => app.value("id:files-editor") === "# Readme\nA");

    // Restore the line selection from the draft reference, then quote it.
    await app.press("id:files-draft-reference-README.md:2-3");
    await app.waitUntil(
      () => app.value("id:files-editor") === "# Readme\nA",
    );
    expect(app.accessibility("id:files-editor")?.label).toContain(
      "README.md, line 2",
    );
    await app.press("id:files-quote-to-chat");
    await app.waitUntil(() => app.texts().includes("Quoted to composer"));
    await app.waitFor("id:files-draft-reference-README.md:2-2");
    // Focus returns to the editor with the selected range still active.
    await app.keyboard.press("shift+b");
    await app.waitUntil(() => app.value("id:files-editor") === "# Readme\nB");
  } finally {
    app.dispose();
  }
});

test("rejects out-of-range historical references without selecting unrelated lines", async () => {
  const app = await openFilesFixture();
  try {
    await app.press("id:fix-request-out-of-range");
    await app.waitUntil(
      () => app.value("id:files-editor") === "# Readme\nneedle in docs\n",
    );
    await app.waitFor("id:files-file-error");
    expect(
      app.texts().some(
        (text) =>
          text.includes("L40-L50") &&
          text.includes("beyond the end of this file") &&
          text.includes("3 lines"),
      ),
    ).toBe(true);
    expect(app.accessibility("id:files-editor")?.label).toBe(
      "File editor: README.md",
    );

    // A valid range in the trailing-newline file still selects and clears the error.
    await app.press("id:fix-request-line");
    await app.waitUntil(() =>
      app.accessibility("id:files-editor")?.label?.includes(
        "README.md, line 2",
      ) === true,
    );
    expect(app.shows("id:files-file-error")).toBe(false);

    // CRLF line endings count the same lines and valid ranges still select.
    await app.press("id:fix-request-crlf-valid");
    await app.waitUntil(
      () => app.value("id:files-editor") === "first\r\nsecond\r\nthird",
    );
    await app.waitUntil(() =>
      app.accessibility("id:files-editor")?.label?.includes(
        "src/crlf.ts, lines 2-3",
      ) === true,
    );
    expect(app.shows("id:files-file-error")).toBe(false);
    await app.press("id:fix-request-crlf-out-of-range");
    await app.waitFor("id:files-file-error");
    expect(
      app.texts().some(
        (text) =>
          text.includes("L4-L5") &&
          text.includes("beyond the end of this file") &&
          text.includes("3 lines"),
      ),
    ).toBe(true);
    expect(app.value("id:files-editor")).toBe("first\r\nsecond\r\nthird");
    expect(app.accessibility("id:files-editor")?.label).toBe(
      "File editor: src/crlf.ts",
    );

    // Truncated files keep their preview and reject references starting beyond
    // the first 1 MiB, while overlapping ranges still clamp to the preview.
    await app.press("id:fix-request-truncated-out-of-range");
    await app.waitUntil(() => app.value("id:files-editor") === "Preview only");
    await app.waitFor("id:files-file-error");
    expect(
      app.texts().some(
        (text) => text.includes("L40-L50") && text.includes("first 1 MiB"),
      ),
    ).toBe(true);
    expect(app.shows("id:files-preview-truncated")).toBe(true);
    expect(app.accessibility("id:files-editor")?.label).toBe(
      "File editor: large.txt",
    );
    await app.press("id:fix-request-truncated-range");
    await app.waitUntil(() =>
      app.accessibility("id:files-editor")?.label?.includes(
        "large.txt, line 1",
      ) === true,
    );
    expect(app.shows("id:files-file-error")).toBe(false);
  } finally {
    app.dispose();
  }
});

test("rejects out-of-range draft references, preserves the draft, and clears the error across threads", async () => {
  const app = await openFilesFixture();
  try {
    await app.press("id:files-entry-README.md");
    await app.waitFor("id:files-editor");
    await app.clear("id:files-editor");
    await app.type("id:files-editor", "draft\nbody\nend");
    await app.waitUntil(() => app.value("id:files-editor") === "draft\nbody\nend");

    await app.press("id:fix-seed-bounds-draft");
    await app.waitFor("id:files-draft-reference-README.md:40-50");
    await app.press("id:files-draft-reference-README.md:40-50");
    await app.waitFor("id:files-file-error");
    await app.waitUntil(() => app.value("id:files-editor") === "draft\nbody\nend");
    expect(
      app.texts().some(
        (text) =>
          text.includes("L40-L50") &&
          text.includes("beyond the end of this file") &&
          text.includes("3 lines"),
      ),
    ).toBe(true);
    expect(app.shows("id:files-draft-status")).toBe(true);
    expect(app.accessibility("id:files-editor")?.label).toBe(
      "File editor: README.md",
    );

    await app.press("id:fix-request-line");
    await app.waitUntil(() =>
      app.accessibility("id:files-editor")?.label?.includes(
        "README.md, lines 2-3",
      ) === true,
    );
    expect(app.shows("id:files-file-error")).toBe(false);
    expect(app.value("id:files-editor")).toBe("draft\nbody\nend");

    await app.press("id:fix-request-out-of-range");
    await app.waitFor("id:files-file-error");
    await app.press("id:fix-select-a2");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("ready:yes:env-a:t-2")),
    );
    await app.waitFor("id:files-entry-thread2.ts");
    expect(app.shows("id:files-file-error")).toBe(false);
    expect(app.shows("id:files-editor")).toBe(false);
    expect(app.shows("id:files-draft-reference-README.md:40-50")).toBe(false);

    await app.press("id:fix-select-a1");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("ready:yes:env-a:t-1")),
    );
    await app.waitUntil(() => app.value("id:files-editor") === "draft\nbody\nend");
    await app.waitFor("id:files-draft-reference-README.md:40-50");
    expect(app.shows("id:files-file-error")).toBe(false);
    expect(app.shows("id:files-draft-status")).toBe(true);
    expect(app.accessibility("id:files-editor")?.label).toBe(
      "File editor: README.md",
    );
  } finally {
    app.dispose();
  }
});

test("keeps drafts across thread switches and reloads, then discards them deliberately", async () => {
  const app = await openFilesFixture();
  try {
    await app.press("id:files-entry-README.md");
    await app.waitFor("id:files-editor");
    await app.clear("id:files-editor");
    await app.type("id:files-editor", "draft\nbody\nend");
    await app.waitUntil(() => app.value("id:files-editor") === "draft\nbody\nend");
    await app.press("id:fix-request-line");
    await app.waitUntil(() => app.value("id:files-editor") === "draft\nbody\nend");
    expect(app.accessibility("id:files-editor")?.label).toContain(
      "README.md, lines 2-3",
    );

    await app.press("id:fix-select-a2");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("ready:yes:env-a:t-2")),
    );
    await app.waitFor("id:files-entry-thread2.ts");
    expect(app.shows("id:files-editor")).toBe(false);
    await app.press("id:fix-select-a1");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("ready:yes:env-a:t-1")),
    );
    await app.waitUntil(
      () => app.value("id:files-editor") === "draft\nbody\nend",
    );
    expect(app.shows("id:files-draft-restored")).toBe(true);
    expect(app.accessibility("id:files-editor")?.label).toContain(
      "README.md, lines 2-3",
    );

    // Force the persisted draft/selection write, then reopen a fresh app with that storage.
    await app.waitUntil(() => {
      const raw = app.storage()[filesContextStorageKey("env-a", "t-1")];
      return typeof raw === "string" && raw.includes("body");
    });
    const saved = await app.storage();
    app.dispose();

    const reloaded = await openFilesFixture(saved);
    try {

      await reloaded.waitUntil(() =>
        reloaded.texts().some((text) => text.includes("ready:yes:env-a:t-1")),
      );
      await reloaded.waitUntil(
        () => reloaded.value("id:files-editor") === "draft\nbody\nend",
      );
      expect(reloaded.shows("id:files-draft-restored")).toBe(true);
      expect(reloaded.accessibility("id:files-editor")?.label).toContain(
        "README.md, lines 2-3",
      );
      // Focusing the restored file restores the persisted selection range.
      await reloaded.press("id:files-entry-README.md");
      await reloaded.waitUntil(
        () => reloaded.value("id:files-editor") === "draft\nbody\nend",
      );
      await reloaded.keyboard.press("shift+b");
      await reloaded.waitUntil(
        () => reloaded.value("id:files-editor") === "draft\nB",
      );
      // Discard drops the stored draft and reloads the disk version.
      await reloaded.press("id:fix-select-a1");
      await reloaded.waitUntil(
        () => reloaded.value("id:files-editor") === "draft\nB",
      );
      await reloaded.press("id:files-discard-draft");
      await reloaded.waitUntil(
        () => reloaded.value("id:files-editor") === "# Readme\nneedle in docs\n",
      );
      expect(reloaded.shows("id:files-draft-status")).toBe(false);
      await reloaded.waitUntil(() => {
        const raw = reloaded.storage()[filesContextStorageKey("env-a", "t-1")];
        return typeof raw === "string" && !raw.includes("draft");
      });
    } finally {
      reloaded.dispose();
    }
  } finally {
    app.dispose();
  }
});

test("groups content results by file with counts, collapses groups, and resets folds on new queries", async () => {
  const app = await openFilesFixture();
  try {
    await app.press("id:files-search-mode-content");
    await app.type("id:files-search-input", "groups");
    await app.submit("id:files-search-input");
    await app.waitFor("id:files-search-group-src/app.ts");
    await app.waitFor("id:files-search-group-README.md");
    await app.waitFor("id:files-search-group-src/util.ts");
    await app.waitFor("id:files-search-result-src/app.ts:1");
    await app.waitFor("id:files-search-result-README.md:2");
    await app.waitFor("id:files-search-result-src/util.ts:1");
    await app.waitFor("id:files-search-result-src/app.ts:3");

    expect(app.texts().some((text) => text.includes("4 matches in 3 files"))).toBe(true);
    expect(app.accessibility("id:files-search-group-src/app.ts")?.label).toContain(
      "Collapse src/app.ts, 2 matches",
    );
    expect(app.accessibility("id:files-search-group-src/app.ts")?.expanded).toBe(true);
    expect(app.accessibility("id:files-search-group-README.md")?.label).toContain(
      "1 match",
    );
    expect(app.accessibility("id:files-search-group-src/util.ts")?.label).toContain(
      "1 match",
    );
    // UTF-16 match ranges inside the first grouped preview still span both emoji-separated hits.
    expect(app.spanStyle("id:files-search-highlight-0-0").backgroundColor).toBeTruthy();
    expect(app.spanStyle("id:files-search-highlight-0-2").backgroundColor).toBeTruthy();
    expect(app.spanStyle("id:files-search-highlight-3-1").backgroundColor).toBeTruthy();

    // Collapsing a file hides its rows but keeps its count and the overall totals.
    await app.press("id:files-search-group-src/app.ts");
    await app.waitFor("id:files-search-result-src/app.ts:1", { state: "gone" });
    await app.waitFor("id:files-search-result-src/app.ts:3", { state: "gone" });
    expect(app.accessibility("id:files-search-group-src/app.ts")?.expanded).toBe(false);
    expect(app.accessibility("id:files-search-group-src/app.ts")?.label).toContain(
      "Expand src/app.ts, 2 matches",
    );
    expect(app.texts().some((text) => text.includes("4 matches in 3 files"))).toBe(true);
    expect(app.shows("id:files-search-result-README.md:2")).toBe(true);

    await app.press("id:files-search-group-src/app.ts");
    await app.waitFor("id:files-search-result-src/app.ts:1");
    await app.waitFor("id:files-search-result-src/app.ts:3");

    // A new query starts with every group expanded.
    await app.press("id:files-search-group-README.md");
    await app.waitFor("id:files-search-result-README.md:2", { state: "gone" });
    await app.clear("id:files-search-input");
    await app.type("id:files-search-input", "needle");
    await app.submit("id:files-search-input");
    await app.waitFor("id:files-search-result-README.md:2");
    await app.waitFor("id:files-search-result-src/app.ts:2");
    expect(app.accessibility("id:files-search-group-README.md")?.expanded).toBe(true);
    expect(app.accessibility("id:files-search-group-src/app.ts")?.expanded).toBe(true);
    expect(app.texts().some((text) => text.includes("2 matches in 2 files"))).toBe(true);
  } finally {
    app.dispose();
  }
});

test("pins content group headers while scrolling and keeps them interactive", async () => {
  const app = await openFilesFixture();
  try {
    await app.press("id:files-search-mode-content");
    await app.type("id:files-search-input", "sticky");
    await app.submit("id:files-search-input");
    await app.waitFor("id:files-search-group-alpha.ts");
    await app.waitFor("id:files-search-result-gamma.ts:15");
    expect(app.spanStyle("id:files-search-token-0-21")?.color).toBeTruthy();

    const scroll = app.layout("id:files-scroll")!;
    const alphaBefore = app.layout("id:files-search-group-alpha.ts")!;
    const style = app.viewStyle("id:files-search-group-alpha.ts")!;
    expect(alphaBefore.y).toBeGreaterThan(scroll.y);
    expect(style.backgroundColor).toBeTruthy();
    expect(parseInt(style.backgroundColor!.slice(-2), 16)).toBeGreaterThanOrEqual(240);

    // Scrolling through a group pins its header at the top of the scroll view.
    await app.wheel("id:files-scroll", { y: 120 });
    await app.wait(50);
    const scrollMid = app.layout("id:files-scroll")!;
    const alphaMid = app.layout("id:files-search-group-alpha.ts")!;
    expect(alphaMid.hidden).toBe(false);
    expect(alphaMid.clipped).toBe(false);
    expect(Math.abs(alphaMid.y - scrollMid.y)).toBeLessThanOrEqual(0.5);

    // The pinned header stays activatable and its keyboard focus is linked.
    await app.press("id:files-search-group-alpha.ts");
    await app.waitFor("id:files-search-result-alpha.ts:1", { state: "gone" });
    expect(app.accessibility("id:files-search-group-alpha.ts")?.expanded).toBe(false);
    await app.keyboard.press("enter");
    await app.waitFor("id:files-search-result-alpha.ts:1");
    expect(app.accessibility("id:files-search-group-alpha.ts")?.expanded).toBe(true);

    // Scrolling to the next group pushes the previous header out and pins the
    // next one at the viewport top.
    const scrollNow = app.layout("id:files-scroll")!;
    const betaNow = app.layout("id:files-search-group-beta.ts")!;
    await app.wheel("id:files-scroll", {
      y: Math.max(1, betaNow.y - scrollNow.y + 4),
    });
    await app.wait(50);
    const scrollBeta = app.layout("id:files-scroll")!;
    const alphaAfter = app.layout("id:files-search-group-alpha.ts")!;
    const betaAfter = app.layout("id:files-search-group-beta.ts")!;
    expect(alphaAfter.y + alphaAfter.height).toBeLessThanOrEqual(
      scrollBeta.y + 0.5,
    );
    expect(Math.abs(betaAfter.y - scrollBeta.y)).toBeLessThanOrEqual(0.5);
  } finally {
    app.dispose();
  }
});

test("links keyboard focus with collapsible group headers", async () => {
  const app = await openFilesFixture();
  try {
    await app.press("id:files-search-mode-content");
    await app.type("id:files-search-input", "groups");
    await app.submit("id:files-search-input");
    await app.waitFor("id:files-search-group-src/app.ts");
    await app.waitFor("id:files-search-result-src/app.ts:1");

    // Pointer activation focuses the disclosure so Enter and Space keep
    // toggling it without losing keyboard focus.
    await app.press("id:files-search-group-src/app.ts");
    await app.waitFor("id:files-search-result-src/app.ts:1", { state: "gone" });
    expect(app.accessibility("id:files-search-group-src/app.ts")?.expanded).toBe(false);
    await app.keyboard.press("enter");
    await app.waitFor("id:files-search-result-src/app.ts:1");
    expect(app.accessibility("id:files-search-group-src/app.ts")?.expanded).toBe(true);
    await app.keyboard.press("space");
    await app.waitFor("id:files-search-result-src/app.ts:1", { state: "gone" });
    expect(app.accessibility("id:files-search-group-src/app.ts")?.expanded).toBe(false);
    await app.keyboard.press("enter");
    await app.waitFor("id:files-search-result-src/app.ts:1");
    expect(app.accessibility("id:files-search-group-src/app.ts")?.expanded).toBe(true);

    // Arrow navigation from a focused collapsed group header expands and
    // focuses the next visible match while keeping other groups folded.
    await app.press("id:files-search-group-src/app.ts");
    await app.waitFor("id:files-search-result-src/app.ts:1", { state: "gone" });
    await app.keyboard.press("down");
    await app.waitFor("id:files-search-result-README.md:2");
    expect(app.accessibility("id:files-search-result-README.md:2")?.selected).toBe(true);
    expect(app.accessibility("id:files-search-group-README.md")?.expanded).toBe(true);
    expect(app.accessibility("id:files-search-group-src/app.ts")?.expanded).toBe(false);

    // Collapsing the focused row's group transfers focus to its header.
    await app.press("id:files-search-group-README.md");
    await app.waitFor("id:files-search-result-README.md:2", { state: "gone" });
    expect(app.accessibility("id:files-search-group-README.md")?.expanded).toBe(false);
    await app.keyboard.press("enter");
    await app.waitFor("id:files-search-result-README.md:2");
    expect(app.accessibility("id:files-search-group-README.md")?.expanded).toBe(true);
    expect(app.accessibility("id:files-search-group-src/app.ts")?.expanded).toBe(false);
  } finally {
    app.dispose();
  }
});

test("keyboard navigation expands collapsed groups, reveals the selected match, and opens its line", async () => {
  const app = await openFilesFixture();
  try {
    await app.press("id:files-search-mode-content");
    await app.type("id:files-search-input", "groups");
    await app.submit("id:files-search-input");
    await app.waitFor("id:files-search-group-README.md");
    await app.waitFor("id:files-search-result-src/app.ts:1");

    await app.press("id:files-search-group-src/app.ts");
    await app.press("id:files-search-group-README.md");
    await app.press("id:files-search-group-src/util.ts");
    await app.waitFor("id:files-search-result-src/app.ts:1", { state: "gone" });
    await app.waitFor("id:files-search-result-README.md:2", { state: "gone" });
    await app.waitFor("id:files-search-result-src/util.ts:1", { state: "gone" });
    await app.waitFor("id:files-search-result-src/app.ts:3", { state: "gone" });

    // ArrowDown crosses into README.md, expands its collapsed group, selects
    // the row, focuses it, and leaves the other collapsed groups closed.
    await app.keyboard.press("down");
    await app.waitFor("id:files-search-result-README.md:2");
    expect(app.accessibility("id:files-search-result-README.md:2")?.selected).toBe(true);
    expect(app.accessibility("id:files-search-group-README.md")?.expanded).toBe(true);
    expect(app.shows("id:files-search-result-src/util.ts:1")).toBe(false);
    expect(app.shows("id:files-search-result-src/app.ts:1")).toBe(false);

    // The focused result row continues across the next collapsed group.
    await app.keyboard.press("down");
    await app.waitFor("id:files-search-result-src/util.ts:1");
    expect(app.accessibility("id:files-search-result-src/util.ts:1")?.selected).toBe(true);
    expect(app.accessibility("id:files-search-group-src/util.ts")?.expanded).toBe(true);
    expect(app.shows("id:files-search-result-src/app.ts:3")).toBe(false);

    // Flat result index 3 is src/app.ts line 3; expanding the app group reveals both rows.
    await app.keyboard.press("down");
    await app.waitFor("id:files-search-result-src/app.ts:3");
    expect(app.accessibility("id:files-search-result-src/app.ts:3")?.selected).toBe(true);
    expect(app.accessibility("id:files-search-group-src/app.ts")?.expanded).toBe(true);
    expect(app.shows("id:files-search-result-src/app.ts:1")).toBe(true);
    expect(app.shows("id:files-search-result-README.md:2")).toBe(true);

    // Wrapping moves to the app group's first match and back without collapsing groups.
    await app.keyboard.press("down");
    await app.waitFor("id:files-search-result-src/app.ts:1");
    expect(app.accessibility("id:files-search-result-src/app.ts:1")?.selected).toBe(true);
    await app.keyboard.press("up");
    expect(app.accessibility("id:files-search-result-src/app.ts:3")?.selected).toBe(true);

    await app.keyboard.press("enter");
    await app.waitUntil(
      () =>
        app.value("id:files-editor") ===
        "const first = 1;\nneedle 😀 needle\nconst third = 3;\n",
    );
    expect(app.accessibility("id:files-editor")?.label).toContain(
      "src/app.ts, line 3",
    );
  } finally {
    app.dispose();
  }
});

test("invalid regex retains literal hits and clears the warning when regex is disabled", async () => {
  const app = await openFilesFixture();
  try {
    await app.press("id:files-search-mode-content");
    await app.press("id:files-search-regex");
    await app.type("id:files-search-input", "(bad");
    await app.submit("id:files-search-input");
    await app.waitFor("id:files-search-regex-warning");
    await app.waitFor("id:files-search-result-src/util.ts:1");
    expect(app.shows("id:files-search-retry")).toBe(false);
    await app.press("id:files-search-regex");
    await app.waitFor("id:files-search-regex-warning", { state: "gone" });
    expect(app.value("id:files-search-input")).toBe("(bad");
  } finally {
    app.dispose();
  }
});

test("bounds content matches to the visible window and loads more while keeping folds and counts", async () => {
  const app = await openFilesFixture();
  try {
    await app.press("id:files-search-mode-content");
    await app.type("id:files-search-input", "window");
    await app.submit("id:files-search-input");
    await app.waitFor("id:files-search-group-window.ts");
    await app.waitFor("id:files-search-result-window.ts:100");
    expect(app.spanStyle("id:files-search-token-0-12")?.color).toBeTruthy();

    expect(app.texts().some((text) => text.includes("155 matches in 2 files"))).toBe(true);
    expect(app.accessibility("id:files-search-group-window.ts")?.label).toContain(
      "Collapse window.ts, 135 matches",
    );
    expect(app.count("label:/^Open window\\.ts, line /")).toBe(100);
    expect(app.shows("id:files-search-result-window.ts:101")).toBe(false);
    expect(app.shows("id:files-search-group-later.ts")).toBe(false);
    expect(app.shows("id:files-search-load-more")).toBe(true);

    // Collapsing a group survives loading the next window segment.
    await app.press("id:files-search-group-window.ts");
    await app.waitFor("id:files-search-result-window.ts:100", { state: "gone" });
    await app.press("id:files-search-load-more");
    await app.waitFor("id:files-search-group-later.ts");
    await app.waitFor("id:files-search-result-later.ts:20");
    expect(app.accessibility("id:files-search-group-window.ts")?.label).toContain(
      "Expand window.ts, 135 matches",
    );
    expect(app.accessibility("id:files-search-group-later.ts")?.label).toContain(
      "Collapse later.ts, 20 matches",
    );
    expect(app.shows("id:files-search-result-window.ts:101")).toBe(false);
    expect(app.shows("id:files-search-load-more")).toBe(false);

    await app.press("id:files-search-group-window.ts");
    await app.waitFor("id:files-search-result-window.ts:135");
    expect(app.count("label:/^Open window\\.ts, line /")).toBe(135);
    expect(app.count("label:/^Open later\\.ts, line /")).toBe(20);
  } finally {
    app.dispose();
  }
});

test("loads the next content match segment when scrolling near the end", async () => {
  const app = await openFilesFixture();
  try {
    await app.press("id:files-search-mode-content");
    await app.type("id:files-search-input", "window");
    await app.submit("id:files-search-input");
    await app.waitFor("id:files-search-group-window.ts");
    await app.waitFor("id:files-search-result-window.ts:100");
    expect(app.shows("id:files-search-result-window.ts:101")).toBe(false);
    expect(app.shows("id:files-search-load-more")).toBe(true);

    await app.wheel("id:files-scroll", { y: 5000 });
    await app.waitFor("id:files-search-group-later.ts");
    await app.waitFor("id:files-search-result-window.ts:135");
    expect(app.shows("id:files-search-load-more")).toBe(false);
  } finally {
    app.dispose();
  }
});

test("keyboard navigation reaches the 100th match and extends the window across segments", async () => {
  const app = await openFilesFixture();
  try {
    await app.press("id:files-search-mode-content");
    await app.type("id:files-search-input", "window");
    await app.submit("id:files-search-input");
    await app.waitFor("id:files-search-group-window.ts");
    await app.waitFor("id:files-search-result-window.ts:100");
    expect(app.shows("id:files-search-result-window.ts:101")).toBe(false);

    for (let index = 0; index < 99; index += 1) {
      await app.keyboard.press("down");
    }
    expect(app.accessibility("id:files-search-result-window.ts:100")?.selected).toBe(true);

    // The 101st match crosses the 100-match window boundary and opens in one step.
    await app.keyboard.press("down");
    await app.waitFor("id:files-search-result-window.ts:101");
    expect(app.accessibility("id:files-search-result-window.ts:101")?.selected).toBe(true);
    await app.waitFor("id:files-search-result-later.ts:20");
    await app.keyboard.press("enter");
    await app.waitUntil(
      () => app.value("id:files-editor")?.split("\n")[100] === "line 101",
    );
    expect(app.accessibility("id:files-editor")?.label).toContain(
      "window.ts, line 101",
    );
  } finally {
    app.dispose();
  }
});

test("keyboard wrap extends the visible match window across file groups", async () => {
  const app = await openFilesFixture();
  try {
    await app.press("id:files-search-mode-content");
    await app.type("id:files-search-input", "window");
    await app.submit("id:files-search-input");
    await app.waitFor("id:files-search-group-window.ts");
    await app.waitFor("id:files-search-result-window.ts:100");
    expect(app.shows("id:files-search-result-window.ts:101")).toBe(false);
    expect(app.shows("id:files-search-group-later.ts")).toBe(false);

    // ArrowUp from the first match wraps to the 155th outside the first window.
    await app.keyboard.press("up");
    await app.waitFor("id:files-search-result-later.ts:20");
    expect(app.accessibility("id:files-search-result-later.ts:20")?.selected).toBe(true);
    expect(app.shows("id:files-search-result-window.ts:101")).toBe(true);
    await app.keyboard.press("enter");
    await app.waitUntil(
      () => app.value("id:files-editor")?.split("\n")[19] === "later line 20",
    );
    expect(app.accessibility("id:files-editor")?.label).toContain(
      "later.ts, line 20",
    );
  } finally {
    app.dispose();
  }
});

test("aligns grouped matches in a shared dynamic line number gutter with accessible previews", async () => {
  const app = await openFilesFixture();
  try {
    await app.press("id:files-search-mode-content");
    await app.type("id:files-search-input", "groups");
    await app.submit("id:files-search-input");
    await app.waitFor("id:files-search-group-src/app.ts");
    await app.waitFor("id:files-search-result-src/app.ts:3");

    const shortLine = app.layout("id:files-search-line-3")!;
    const firstLine = app.layout("id:files-search-line-0")!;
    const readmeLine = app.layout("id:files-search-line-1")!;
    const shortPreview = app.layout("id:files-search-preview-3")!;
    const firstPreview = app.layout("id:files-search-preview-0")!;
    expect(shortLine.width).toBe(40);
    expect(firstLine.x).toBe(shortLine.x);
    expect(firstLine.width).toBe(shortLine.width);
    expect(readmeLine.x).toBe(shortLine.x);
    expect(readmeLine.width).toBe(shortLine.width);
    expect(firstPreview.x).toBe(shortPreview.x);
    expect(shortPreview.x).toBeGreaterThan(shortLine.x + shortLine.width);
    expect(
      app.accessibility("id:files-search-result-src/app.ts:3")?.label,
    ).toBe("Open src/app.ts, line 3");
    expect(
      app.accessibility("id:files-search-result-src/app.ts:3")?.description,
    ).toBe("last groups");

    // A 6-digit line widens the gutter for every visible group while staying aligned.
    await app.clear("id:files-search-input");
    await app.type("id:files-search-input", "longlines");
    await app.submit("id:files-search-input");
    await app.waitFor(`id:files-search-group-${LONG_SEARCH_PATH}`);
    await app.waitFor("id:files-search-result-README.md:42");
    const longLine = app.layout("id:files-search-line-1")!;
    const longFirstLine = app.layout("id:files-search-line-0")!;
    const longReadmeLine = app.layout("id:files-search-line-2")!;
    expect(longLine.width).toBe(46);
    expect(longFirstLine.width).toBe(46);
    expect(longReadmeLine.width).toBe(46);
    expect(longFirstLine.x).toBe(longReadmeLine.x);
    expect(app.layout("id:files-search-preview-0")!.x).toBe(
      app.layout("id:files-search-preview-2")!.x,
    );
    expect(
      app.accessibility(`id:files-search-result-${LONG_SEARCH_PATH}:123456`)
        ?.description,
    ).toBe("long needle sixth line");
  } finally {
    app.dispose();
  }
});

test("highlights syntax tokens inside UTF-16 match ranges and degrades on long or unsupported lines", async () => {
  const app = await openFilesFixture();
  try {
    await app.press("id:files-search-mode-content");
    await app.type("id:files-search-input", "syntax");
    await app.submit("id:files-search-input");
    await app.waitFor("id:files-search-group-src/highlight.ts");
    await app.waitFor("id:files-search-result-src/highlight.ts:1");
    await app.waitFor("id:files-search-result-src/long.ts:1");
    await app.waitFor("id:files-search-result-assets/blob.unknown:1");

    const keywordColor = app.spanStyle("id:files-search-token-0-0")?.color;
    const stringColor = app.spanStyle("id:files-search-token-0-16")?.color;
    const commentColor = app.spanStyle("id:files-search-token-0-38")?.color;
    expect(keywordColor).toBeTruthy();
    expect(stringColor).toBeTruthy();
    expect(commentColor).toBeTruthy();
    expect(new Set([keywordColor, stringColor, commentColor]).size).toBe(3);

    // All four UTF-16 match ranges stay highlighted while syntax tokens color
    // the string and comment slices they cut across.
    for (const part of [1, 3, 5, 7]) {
      expect(
        app.spanStyle(`id:files-search-highlight-0-${part}`)?.backgroundColor,
      ).toBeTruthy();
    }
    expect(app.spanStyle("id:files-search-token-1-0")?.color).toBeTruthy();
    expect(app.spanStyle("id:files-search-token-1-9")?.color).toBeTruthy();
    expect(app.spanStyle("id:files-search-token-1-48")?.color).toBeTruthy();
    expect(
      app.accessibility("id:files-search-result-src/highlight.ts:1")?.description,
    ).toBe('const syntax = "syntax 😀 syntax"; // syntax');
    expect(
      app.accessibility("id:files-search-result-src/highlight.ts:2")?.description,
    ).toBe("function syntax(count: number) { return count + 42; }");

    // Folding hides syntax-colored rows without losing group totals.
    await app.press("id:files-search-group-src/highlight.ts");
    await app.waitFor("id:files-search-result-src/highlight.ts:1", { state: "gone" });
    await app.waitFor("id:files-search-result-src/highlight.ts:2", { state: "gone" });
    expect(app.accessibility("id:files-search-group-src/highlight.ts")?.label).toContain(
      "Expand src/highlight.ts, 2 matches",
    );
    expect(app.texts().some((text) => text.includes("4 matches in 3 files"))).toBe(true);

    // A long preview (>500 UTF-16 units) keeps match highlighting but drops
    // syntax token spans; an unsupported extension also stays plain.
    expect(app.spanStyle("id:files-search-highlight-2-1")?.backgroundColor).toBeTruthy();
    expect(app.shows("id:files-search-token-2-6")).toBe(false);
    expect(app.spanStyle("id:files-search-highlight-3-1")?.backgroundColor).toBeTruthy();
    expect(app.spanStyle("id:files-search-highlight-3-3")?.backgroundColor).toBeTruthy();
    expect(app.shows("id:files-search-token-3-6")).toBe(false);
    expect(
      app.accessibility("id:files-search-result-assets/blob.unknown:1")?.description,
    ).toBe("const syntax = 42; // syntax");

    await app.press("id:files-search-group-src/highlight.ts");
    await app.waitFor("id:files-search-result-src/highlight.ts:1");
    expect(app.spanStyle("id:files-search-token-0-0")?.color).toBe(keywordColor);
  } finally {
    app.dispose();
  }
});

test("keeps syntax-colored search rows contained in narrow panels", async () => {
  const app = await openFilesFixture(undefined, 250);
  try {
    await app.press("id:files-search-mode-content");
    await app.type("id:files-search-input", "syntax");
    await app.submit("id:files-search-input");
    await app.waitFor("id:files-search-group-src/highlight.ts");
    await app.waitFor("id:files-search-result-src/highlight.ts:1");

    const scroll = app.layout("id:files-scroll")!;
    const group = app.layout("id:files-search-group-src/highlight.ts")!;
    const row = app.layout("id:files-search-result-src/highlight.ts:1")!;
    const preview = app.layout("id:files-search-preview-0")!;
    expect(group.x).toBeGreaterThanOrEqual(scroll.x - 0.5);
    expect(group.x + group.width).toBeLessThanOrEqual(
      scroll.x + scroll.width + 0.5,
    );
    expect(row.x + row.width).toBeLessThanOrEqual(
      scroll.x + scroll.width + 0.5,
    );
    expect(preview.x + preview.width).toBeLessThanOrEqual(
      row.x + row.width + 0.5,
    );
    expect(app.spanStyle("id:files-search-token-0-0")?.color).toBeTruthy();
    expect(app.spanStyle("id:files-search-token-0-16")?.color).toBeTruthy();
    expect(
      app.spanStyle("id:files-search-highlight-0-1")?.backgroundColor,
    ).toBeTruthy();
    expect(
      app.viewStyle("id:files-search-group-src/highlight.ts")?.backgroundColor,
    ).toBeTruthy();
  } finally {
    app.dispose();
  }
});

test("stacks long search paths cleanly in narrow panels without losing accessibility", async () => {
  const app = await openFilesFixture(undefined, 250);
  try {
    await app.press("id:files-search-mode-content");
    await app.type("id:files-search-input", "longlines");
    await app.submit("id:files-search-input");
    await app.waitFor(`id:files-search-group-${LONG_SEARCH_PATH}`);
    await app.waitFor(`id:files-search-result-${LONG_SEARCH_PATH}:123456`);
    await app.waitFor(`id:files-search-group-directory-${LONG_SEARCH_PATH}`);

    const scroll = app.layout("id:files-scroll")!;
    const group = app.layout(`id:files-search-group-${LONG_SEARCH_PATH}`)!;
    const name = app.layout(`id:files-search-group-name-${LONG_SEARCH_PATH}`)!;
    const directory = app.layout(
      `id:files-search-group-directory-${LONG_SEARCH_PATH}`,
    )!;
    expect(group.x).toBeGreaterThanOrEqual(scroll.x - 0.5);
    expect(group.x + group.width).toBeLessThanOrEqual(
      scroll.x + scroll.width + 0.5,
    );
    expect(name.x).toBeGreaterThanOrEqual(group.x - 0.5);
    expect(name.x + name.width).toBeLessThanOrEqual(group.x + group.width + 0.5);
    expect(directory.y).toBeGreaterThanOrEqual(name.y + name.height - 0.5);
    expect(directory.x).toBeGreaterThanOrEqual(group.x - 0.5);
    expect(directory.x + directory.width).toBeLessThanOrEqual(
      group.x + group.width + 0.5,
    );

    const groupAccessibility = app.accessibility(
      `id:files-search-group-${LONG_SEARCH_PATH}`,
    );
    expect(groupAccessibility?.label).toContain(
      `Collapse ${LONG_SEARCH_PATH}, 2 matches`,
    );
    expect(groupAccessibility?.expanded).toBe(true);
    const row = app.layout(
      `id:files-search-result-${LONG_SEARCH_PATH}:123456`,
    )!;
    const preview = app.layout("id:files-search-preview-1")!;
    expect(row.x + row.width).toBeLessThanOrEqual(
      scroll.x + scroll.width + 0.5,
    );
    expect(preview.x + preview.width).toBeLessThanOrEqual(
      row.x + row.width + 0.5,
    );
    const rowAccessibility = app.accessibility(
      `id:files-search-result-${LONG_SEARCH_PATH}:123456`,
    );
    expect(rowAccessibility?.label).toBe(
      `Open ${LONG_SEARCH_PATH}, line 123456`,
    );
    expect(rowAccessibility?.description).toBe("long needle sixth line");
  } finally {
    app.dispose();
  }
});

test("shows draft and disk differences, confirms discard, and restores editor focus", async () => {
  const app = await openFilesFixture();
  try {
    await app.press("id:files-entry-README.md");
    await app.waitFor("id:files-editor");
    await app.clear("id:files-editor");
    await app.type("id:files-editor", "draft\nbody\nend");
    await app.press("id:fix-request-line");
    await app.waitUntil(
      () => app.value("id:files-editor") === "draft\nbody\nend",
    );
    expect(app.accessibility("id:files-editor")?.label).toContain(
      "README.md, lines 2-3",
    );

    await app.press("id:files-save");
    await app.waitUntil(() => app.texts().includes("external version 1"));
    await app.waitFor("id:files-conflict-diff-toggle");
    expect(app.shows("id:files-conflict-diff")).toBe(false);

    await app.press("id:files-conflict-diff-toggle");
    await app.waitFor("id:files-conflict-diff");
    expect(app.texts("id:files-conflict-diff-summary")[0]).toContain(
      "3 differing rows",
    );
    expect(app.texts("id:files-conflict-diff-draft-0")[0]).toBe("draft");
    expect(app.texts("id:files-conflict-diff-disk-0")[0]).toBe(
      "external version 1",
    );
    expect(app.texts("id:files-conflict-diff-draft-1")[0]).toBe("body");
    expect(app.texts("id:files-conflict-diff-draft-2")[0]).toBe("end");

    // Discard from the draft bar also asks first while a conflict is pending.
    await app.press("id:files-discard-draft");
    await app.waitFor("id:files-conflict-discard-confirm");
    expect(app.texts("id:files-conflict-discard-message")[0]).toContain(
      "Discard your local draft",
    );
    expect(app.value("id:files-editor")).toBe("draft\nbody\nend");

    // The cancel control is focused, so Enter keeps the draft and returns focus
    // to the editor with the selected lines intact.
    await app.keyboard.press("enter");
    await app.waitFor("id:files-conflict-discard-confirm", { state: "gone" });
    expect(app.value("id:files-editor")).toBe("draft\nbody\nend");
    await app.keyboard.press("shift+a");
    await app.waitUntil(
      () => app.value("id:files-editor") === "draft\nA",
    );

    // Reloading the disk version prompts again, then drops the draft on confirm.
    await app.press("id:files-conflict-reload");
    await app.waitFor("id:files-conflict-discard-confirm");
    await app.press("id:files-conflict-reload-confirm");
    await app.waitUntil(
      () => app.value("id:files-editor") === "external version 1",
    );
    await app.waitFor("id:files-conflict", { state: "gone" });
    await app.waitFor("id:files-conflict-diff", { state: "gone" });
    expect(app.shows("id:files-draft-status")).toBe(false);
  } finally {
    app.dispose();
  }
});

test("updates conflict differences on a second overwrite and restores focus after saving", async () => {
  const app = await openFilesFixture();
  try {
    await app.press("id:files-entry-README.md");
    await app.waitFor("id:files-editor");
    await app.clear("id:files-editor");
    await app.type("id:files-editor", "draft\nbody\nend");
    await app.press("id:fix-request-line");
    await app.waitUntil(
      () => app.value("id:files-editor") === "draft\nbody\nend",
    );
    expect(app.accessibility("id:files-editor")?.label).toContain(
      "README.md, lines 2-3",
    );

    await app.press("id:files-save");
    await app.waitUntil(() => app.texts().includes("external version 1"));
    await app.press("id:files-conflict-diff-toggle");
    await app.waitFor("id:files-conflict-diff");
    expect(app.texts("id:files-conflict-diff-disk-0")[0]).toBe(
      "external version 1",
    );

    await app.press("id:files-conflict-overwrite");
    await app.waitUntil(() => app.texts().includes("external version 2"));
    expect(app.texts("id:files-conflict-diff-disk-0")[0]).toBe(
      "external version 2",
    );
    expect(app.value("id:files-editor")).toBe("draft\nbody\nend");
    expect(app.accessibility("id:files-editor")?.label).toContain(
      "README.md, lines 2-3",
    );
    expect(app.shows("id:files-conflict-discard-confirm")).toBe(false);

    await app.press("id:files-conflict-overwrite");
    await app.waitUntil(() => app.texts().includes("Saved README.md"));
    await app.waitFor("id:files-conflict", { state: "gone" });
    await app.waitFor("id:files-conflict-diff", { state: "gone" });
    expect(
      app.texts().some((text) => text.includes("save|revision-1")),
    ).toBe(true);
    expect(
      app.texts().some((text) => text.includes("save|revision-2")),
    ).toBe(true);

    // Focus returns to the editor with the selection still active, so typing
    // replaces the selected draft lines instead of being lost with the panel.
    await app.keyboard.press("shift+a");
    await app.waitUntil(
      () => app.value("id:files-editor") === "draft\nA",
    );
  } finally {
    app.dispose();
  }
});

test("keeps conflict diff and overwrite disabled when disk content is unavailable", async () => {
  const app = await openFilesFixture();
  try {
    await app.press("id:fix-omit-conflict-content");
    await app.press("id:files-entry-README.md");
    await app.waitFor("id:files-editor");
    await app.clear("id:files-editor");
    await app.type("id:files-editor", "local edits");
    await app.press("id:files-save");
    await app.waitFor("id:files-conflict");
    expect(
      app.texts().some((text) => text.includes("(disk content unavailable)")),
    ).toBe(true);
    expect(app.enabled("id:files-conflict-diff-toggle")).toBe(false);
    expect(app.enabled("id:files-conflict-overwrite")).toBe(false);

    await app.press("id:files-conflict-reload");
    await app.waitFor("id:files-conflict-discard-confirm");
    expect(app.value("id:files-editor")).toBe("local edits");
    await app.press("id:files-conflict-reload-confirm");
    await app.waitUntil(
      () => app.value("id:files-editor") === "external version 1",
    );
    await app.waitFor("id:files-conflict", { state: "gone" });
  } finally {
    app.dispose();
  }
});

test("clears conflict diff and discard confirmation across environment switches", async () => {
  const app = await openFilesFixture();
  try {
    await app.press("id:files-entry-README.md");
    await app.waitFor("id:files-editor");
    await app.clear("id:files-editor");
    await app.type("id:files-editor", "local edits");
    await app.press("id:files-save");
    await app.waitUntil(() => app.texts().includes("external version 1"));
    await app.press("id:files-conflict-diff-toggle");
    await app.waitFor("id:files-conflict-diff");
    await app.press("id:files-conflict-reload");
    await app.waitFor("id:files-conflict-discard-confirm");

    await app.press("id:fix-select-b1");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("ready:yes:env-b:t-1")),
    );
    await app.waitFor("id:files-entry-b.ts");
    expect(app.shows("id:files-conflict")).toBe(false);
    expect(app.shows("id:files-conflict-diff")).toBe(false);
    expect(app.shows("id:files-conflict-discard-confirm")).toBe(false);
    expect(app.shows("id:files-editor")).toBe(false);

    await app.press("id:fix-select-a1");
    await app.waitUntil(() =>
      app.texts().some((text) => text.includes("ready:yes:env-a:t-1")),
    );
    await app.waitFor("id:files-entry-README.md");
    await app.waitUntil(
      () => app.value("id:files-editor") === "local edits",
    );
    expect(app.shows("id:files-conflict")).toBe(false);
    expect(app.shows("id:files-conflict-diff")).toBe(false);
    expect(app.shows("id:files-conflict-discard-confirm")).toBe(false);
  } finally {
    app.dispose();
  }
});

test("external deletion keeps the editor draft until explicit create-only publication", async () => {
  const app = await openFilesFixture();
  try {
    await app.press("id:files-entry-README.md");
    await app.waitFor("id:files-editor");
    await app.clear("id:files-editor");
    await app.type("id:files-editor", "surviving draft");
    await app.press("id:fix-deleted");
    await app.press("id:files-save");
    await app.waitFor("id:files-conflict-recreate");
    expect(app.enabled("id:files-conflict-overwrite")).toBe(false);
    expect(app.enabled("id:files-conflict-reload")).toBe(false);
    expect(app.value("id:files-editor")).toBe("surviving draft");
    await app.press("id:files-conflict-recreate");
    await app.waitFor("id:files-conflict", {state: "gone"});
    expect(app.texts().some(text => text.includes("save|create"))).toBe(true);
    expect(app.value("id:files-editor")).toBe("surviving draft");
  } finally {
    app.dispose();
  }
});

test("file name filters rerun the same query for directories, files and images", async () => {
  const app = await openFilesFixture(undefined, 390);
  try {
    await app.type("id:files-search-input", "src");
    await app.submit("id:files-search-input");
    await app.waitFor("id:files-entry-result-src/app.ts");
    await app.press("id:files-entry-filter");
    await app.press("text:Folders");
    await app.waitFor("id:files-entry-result-src");
    expect(app.shows("id:files-entry-result-src/app.ts")).toBe(false);
    await app.press("id:files-entry-filter");
    await app.press("text:Images");
    await app.waitFor("id:files-entry-result-src/icon.png");
    expect(app.shows("id:files-entry-result-src")).toBe(false);
    expect(app.shows("id:files-entry-result-src/app.ts")).toBe(false);
    await app.press("id:files-entry-filter");
    await app.press("text:Files only");
    await app.waitFor("id:files-entry-result-src/app.ts");
    expect(app.shows("id:files-entry-result-src")).toBe(false);
  } finally {
    app.dispose();
  }
});
