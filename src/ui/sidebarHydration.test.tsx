import { describe, expect, open, test } from "nsh/test";

describe("Sidebar shell snapshot hydration", () => {
  test("transitions cleanly from Loading workspace to Topic tree and project threads without runtime error", async () => {
    const app = await open("./sidebarHydration.fixture.tsx", {
      platform: "linux",
      width: 400,
      height: 800,
    });
    try {
      await app.waitFor("id:sidebar-topic-topic-1");
      await app.waitFor("id:thread-thread-worker-1");
      await app.waitFor("id:thread-thread-normal-1");
      const allTexts = app.texts();
      expect(allTexts).toContain("C-Gear UI & UX Polish");
      expect(allTexts).toContain("Implement Issue #139");
      expect(allTexts).toContain("Normal thread");
      expect(allTexts).not.toContain("Loading workspace…");
    } finally {
      app.dispose();
    }
  });

  test("marks only multi-project Topics, and pressing the marker opens the Topic", async () => {
    const app = await open("./sidebarHydration.fixture.tsx", {
      platform: "linux",
      width: 400,
      height: 800,
    });
    try {
      await app.waitFor("id:sidebar-topic-projects-topic-2");
      expect(app.count("id:sidebar-topic-projects-topic-1")).toBe(0);
      expect(app.texts()).not.toContain("1p");
      expect(app.texts()).not.toContain("2p");
      await app.press("id:sidebar-topic-projects-topic-2");
      expect(app.texts("id:active-thread")).toContain("thread-lead-2");
    } finally {
      app.dispose();
    }
  });
});
