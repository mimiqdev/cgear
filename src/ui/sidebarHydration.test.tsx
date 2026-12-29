import { describe, expect, open, test } from "nsh/test";

type App = Awaited<ReturnType<typeof open>>;

function frameOf(app: App, testID: string) {
  const pending = [...app.layoutTree()];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (node.testID === testID) return node.frame;
    pending.push(...node.children);
  }
  throw new Error(`${testID} is not on screen`);
}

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

  test("hover actions leave the multi-project marker uncovered", async () => {
    const app = await open("./sidebarHydration.fixture.tsx", {
      platform: "linux",
      width: 400,
      height: 800,
    });
    try {
      await app.waitFor("id:sidebar-topic-projects-topic-2");
      await app.hover("id:sidebar-topic-projects-topic-2");
      await app.waitFor("id:topic-overview-topic-2");
      const marker = frameOf(app, "sidebar-topic-projects-topic-2");
      const firstAction = frameOf(app, "topic-overview-topic-2");
      expect(marker.x + marker.width <= firstAction.x).toBe(true);
    } finally {
      app.dispose();
    }
  });

  test("left-aligns Topic Completed header and indents it with child rows", async () => {
    const app = await open("./sidebarHydration.fixture.tsx", {
      platform: "linux",
      width: 400,
      height: 800,
    });
    try {
      await app.waitFor("id:sidebar-topic-topic-1");
      await app.waitFor("id:thread-thread-worker-1");
      const findNode = (predicate: (node: ReturnType<App["layoutTree"]>[number]) => boolean) => {
        const pending = [...app.layoutTree()];
        for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
          if (predicate(node)) return node;
          pending.push(...node.children);
        }
        return null;
      };
      const completedHeader = findNode((node) =>
        (node.testID ?? "").startsWith("sidebar-topic-completed-header-"),
      );
      if (completedHeader === null) {
        throw new Error("sidebar-topic-completed-header is not on screen");
      }
      const leadToggle = frameOf(app, "thread-toggle-thread-lead-1");
      const activeChildRow = frameOf(app, "thread-thread-worker-1");
      const completedLabel = completedHeader.children.find((child) => child.type === "text");
      if (completedLabel === undefined) {
        throw new Error("Completed (N) label node is not inside completed header");
      }
      const firstHeaderChild = completedHeader.children.reduce(
        (leftmost, child) => (child.frame.x < leftmost.frame.x ? child : leftmost),
        completedHeader.children[0]!,
      );
      // Chevron (leftmost child inside Completed header) aligns with child rows, never centered.
      expect(firstHeaderChild.frame.x).toBe(activeChildRow.x);
      expect(activeChildRow.x > leadToggle.x).toBe(true);
      expect(completedLabel.frame.x < completedHeader.frame.x + completedHeader.frame.width / 2).toBe(
        true,
      );

      // Expanding reveals completed child aligned with active child rows.
      await app.press(`id:${completedHeader.testID}`);
      await app.waitFor("id:thread-thread-completed-1");
      const completedChildRow = frameOf(app, "thread-thread-completed-1");
      expect(completedChildRow.x).toBe(activeChildRow.x);
      expect(completedChildRow.y > completedHeader.frame.y).toBe(true);

      // Selecting the completed child keeps it below Completed (1) with the count unchanged.
      await app.press("id:thread-thread-completed-1");
      expect(app.texts("id:active-thread")).toContain("thread-completed-1");
      const completedHeaderAfterSelect = frameOf(app, completedHeader.testID!);
      const completedChildAfterSelect = frameOf(app, "thread-thread-completed-1");
      expect(completedChildAfterSelect.y > completedHeaderAfterSelect.y).toBe(true);
      expect(app.texts(`id:${completedHeader.testID}`)).toContain("Completed (1)");
    } finally {
      app.dispose();
    }
  });

  test("auto-expands collapsed Completed shelf when navigating to a completed child, while manual collapse still works", async () => {
    const app = await open("./sidebarHydration.fixture.tsx", {
      platform: "linux",
      width: 400,
      height: 800,
    });
    try {
      await app.waitFor("id:sidebar-topic-topic-1");
      await app.waitFor("id:thread-thread-worker-1");
      const findCompletedHeader = () => {
        const pending = [...app.layoutTree()];
        for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
          if ((node.testID ?? "").startsWith("sidebar-topic-completed-header-")) return node;
          pending.push(...node.children);
        }
        return null;
      };
      const completedHeader = findCompletedHeader();
      if (completedHeader === null) {
        throw new Error("sidebar-topic-completed-header is not on screen");
      }
      expect(app.count("id:thread-thread-completed-1")).toBe(0);

      // Navigating while collapsed auto-expands Completed (1) so the thread is visible below it.
      await app.press("id:open-completed-thread");
      await app.waitFor("id:thread-thread-completed-1");
      expect(app.texts("id:active-thread")).toContain("thread-completed-1");
      const headerAfterNav = frameOf(app, completedHeader.testID!);
      const childAfterNav = frameOf(app, "thread-thread-completed-1");
      expect(childAfterNav.y > headerAfterNav.y).toBe(true);

      // Manually collapsing Completed (1) still works while the completed thread remains active.
      await app.press(`id:${completedHeader.testID}`);
      expect(app.count("id:thread-thread-completed-1")).toBe(0);
      expect(app.texts("id:active-thread")).toContain("thread-completed-1");
    } finally {
      app.dispose();
    }
  });
});
