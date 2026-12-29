import { describe, expect, open, test } from "nsh/test";

describe("CommandPalette Threads section", () => {
  test("collapses Threads by default on empty query and hides settled/archived/completed subagent children", async () => {
    const app = await open("./commandPalette.fixture.tsx", {
      platform: "linux",
      width: 900,
      height: 700,
    });
    try {
      await app.waitFor("id:command-palette-threads-toggle");
      const texts = app.texts();
      expect(texts).toContain("Threads (3)");
      expect(texts).toContain("Show");
      // Projects and quick actions stay immediately visible when Threads is collapsed.
      expect(texts).toContain("C-Gear Studio");
      // Thread rows are collapsed on empty query.
      expect(app.count("id:command-palette-thread-t-active-1")).toBe(0);
      expect(app.count("id:command-palette-thread-t-sub-done")).toBe(0);
      expect(app.count("id:command-palette-thread-t-settled-top")).toBe(0);
      expect(app.count("id:command-palette-thread-t-archived")).toBe(0);
    } finally {
      app.dispose();
    }
  });

  test("toggles Threads open and closed by press and by keyboard", async () => {
    const app = await open("./commandPalette.fixture.tsx", {
      platform: "linux",
      width: 900,
      height: 700,
    });
    try {
      await app.waitFor("id:command-palette-threads-toggle");
      // Click toggle to expand.
      await app.press("id:command-palette-threads-toggle");
      await app.waitFor("id:command-palette-thread-t-active-1");
      expect(app.count("id:command-palette-thread-t-active-2")).toBe(1);
      expect(app.count("id:command-palette-thread-t-sub-running")).toBe(1);
      // Settled, archived, and completed subagent children stay excluded from empty query.
      expect(app.count("id:command-palette-thread-t-sub-done")).toBe(0);
      expect(app.count("id:command-palette-thread-t-settled-top")).toBe(0);
      expect(app.count("id:command-palette-thread-t-archived")).toBe(0);
      expect(app.texts()).toContain("Hide");

      // Click toggle again to collapse.
      await app.press("id:command-palette-threads-toggle");
      expect(app.count("id:command-palette-thread-t-active-1")).toBe(0);
      expect(app.texts()).toContain("Show");

      // Keyboard: Enter on the highlighted toggle row expands without closing.
      await app.keyboard.press("enter");
      await app.waitFor("id:command-palette-thread-t-active-1");
      expect(app.texts("id:palette-open")).toContain("open");

      // Keyboard: Down moves to first thread and Enter selects it + closes.
      await app.keyboard.press("down");
      await app.keyboard.press("enter");
      expect(app.texts("id:palette-open")).toContain("closed");
      expect(app.texts("id:selected-thread")).toContain("t-active-1");
    } finally {
      app.dispose();
    }
  });

  test("searches all threads including settled, archived, and subagent children when query is non-empty", async () => {
    const app = await open("./commandPalette.fixture.tsx", {
      platform: "linux",
      width: 900,
      height: 700,
    });
    try {
      await app.waitFor("id:command-palette-threads-toggle");
      // Search for a settled subagent child thread.
      await app.type("id:command-palette", "Settled Subagent");
      await app.waitFor("id:command-palette-thread-t-sub-done");
      expect(app.count("id:command-palette-threads-toggle")).toBe(0);

      // Escape clears the query and restores collapsed empty-query default.
      await app.keyboard.press("escape");
      await app.waitFor("id:command-palette-threads-toggle");
      expect(app.count("id:command-palette-thread-t-sub-done")).toBe(0);
      expect(app.texts("id:palette-open")).toContain("open");

      // Second Escape closes the palette.
      await app.keyboard.press("escape");
      expect(app.texts("id:palette-open")).toContain("closed");
    } finally {
      app.dispose();
    }
  });

  test("navigates straight past collapsed Threads to Projects with Down and Enter", async () => {
    const app = await open("./commandPalette.fixture.tsx", {
      platform: "linux",
      width: 900,
      height: 700,
    });
    try {
      await app.waitFor("id:command-palette-threads-toggle");
      // First enabled row is Threads (3); Down lands directly on the first Project.
      await app.keyboard.press("down");
      await app.keyboard.press("enter");
      expect(app.texts("id:palette-open")).toContain("closed");
      expect(app.texts("id:selected-project")).toContain("proj-cgear");
      expect(app.texts("id:selected-thread")).toContain("none");
    } finally {
      app.dispose();
    }
  });
});
