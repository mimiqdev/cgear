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

  test("the New split button's menu opens the New Topic dialog", async () => {
    const app = await open("./sidebarHydration.fixture.tsx", {
      platform: "linux",
      width: 400,
      height: 800,
    });
    try {
      await app.waitFor("id:sidebar-topic-topic-1");
      expect(app.count("id:new-topic-title-input")).toBe(0);
      await app.press("id:sidebar-new-menu");
      await app.waitFor("id:sidebar-new-topic");
      await app.press("id:sidebar-new-topic");
      await app.waitFor("id:new-topic-title-input");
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

  test("aligns sidebar left/right rails and nests expanded Completed children inside Completed header", async () => {
    const app = await open("./sidebarHydration.fixture.tsx", {
      platform: "linux",
      width: 400,
      height: 800,
    });
    try {
      await app.waitFor("id:sidebar-topic-topic-1");
      await app.waitFor("id:thread-thread-worker-1");
      await app.waitFor("id:thread-thread-normal-1");
      const findNode = (predicate: (node: ReturnType<App["layoutTree"]>[number]) => boolean) => {
        const pending = [...app.layoutTree()];
        for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
          if (predicate(node)) return node;
          pending.push(...node.children);
        }
        return null;
      };
      const firstTextNode = (node: ReturnType<App["layoutTree"]>[number]) => {
        const pending = [node];
        for (let cur = pending.shift(); cur !== undefined; cur = pending.shift()) {
          if (cur.type === "text") return cur;
          pending.push(...cur.children);
        }
        return null;
      };
      const rightEdge = (frame: { x: number; width: number }) => frame.x + frame.width;

      const topicsToggle = findNode((node) => node.testID === "sidebar-topics-toggle");
      const threadsToggle = findNode((node) => node.testID === "sidebar-threads-toggle");
      const completedHeader = findNode((node) =>
        (node.testID ?? "").startsWith("sidebar-topic-completed-header-"),
      );
      const completedArchive = findNode((node) =>
        (node.testID ?? "").startsWith("sidebar-topic-archive-completed-"),
      );
      if (topicsToggle === null) {
        throw new Error("sidebar-topics-toggle is not on screen");
      }
      if (threadsToggle === null) {
        throw new Error("sidebar-threads-toggle is not on screen");
      }
      if (completedHeader === null) {
        throw new Error("sidebar-topic-completed-header is not on screen");
      }
      if (completedArchive === null) {
        throw new Error("sidebar-topic-archive-completed is not on screen");
      }
      const allTopicsBtn = frameOf(app, "sidebar-all-topics");
      const topicsLabel = firstTextNode(topicsToggle);
      const threadsLabel = firstTextNode(threadsToggle);
      const leadToggle = frameOf(app, "thread-toggle-thread-lead-1");
      const leadTitle = firstTextNode(findNode((node) => node.testID === "sidebar-topic-topic-1")!);
      const emptyLeadNode = findNode((node) => node.testID === "sidebar-topic-topic-2")!;
      const emptyLeadTitle = firstTextNode(emptyLeadNode);
      const multiProjectMarker = frameOf(app, "sidebar-topic-projects-topic-2");
      const activeChildNode = findNode((node) => node.testID === "thread-thread-worker-1")!;
      const activeChildTitle = firstTextNode(activeChildNode);
      const completedLabel = completedHeader.children.find((child) => child.type === "text");
      const nonTextHeaderChildren = completedHeader.children.filter((child) => child.type !== "text");
      if (
        topicsLabel === null ||
        threadsLabel === null ||
        leadTitle === null ||
        emptyLeadTitle === null ||
        activeChildTitle === null ||
        completedLabel === undefined
      ) {
        throw new Error("Expected title nodes are missing");
      }
      // Completed header renders only the chevron + label (no redundant check icon).
      expect(nonTextHeaderChildren.length).toBe(1);
      const completedChevron = nonTextHeaderChildren[0]!;

      // Strict left-to-right hierarchy: TOPICS toggle === THREADS toggle === Lead toggle < Completed chevron < label === active child title.
      expect(topicsToggle.frame.x <= leadToggle.x).toBe(true);
      expect(topicsToggle.frame.x).toBe(leadToggle.x);
      expect(threadsToggle.frame.x).toBe(topicsToggle.frame.x);
      expect(threadsLabel.frame.x).toBe(topicsLabel.frame.x);
      expect(threadsLabel.frame.x).toBe(leadTitle.frame.x);
      expect(completedChevron.frame.x > leadToggle.x).toBe(true);
      expect(completedLabel.frame.x).toBe(activeChildTitle.frame.x);
      expect(leadTitle.frame.x).toBe(activeChildTitle.frame.x);
      // Childless multi-project Topic Lead keeps its title aligned with Lead & active child titles, with badge after the title.
      expect(emptyLeadTitle.frame.x).toBe(leadTitle.frame.x);
      expect(multiProjectMarker.x >= emptyLeadTitle.frame.x + emptyLeadTitle.frame.width).toBe(true);
      expect(completedLabel.frame.x < completedHeader.frame.x + completedHeader.frame.width / 2).toBe(
        true,
      );

      // Right-edge alignment across TOPICS "All", Completed archive button, and hovered thread row action.
      expect(Math.abs(rightEdge(allTopicsBtn) - rightEdge(completedArchive.frame)) <= 2).toBe(true);
      // Both section headers keep one row height without a trailing action.
      expect(frameOf(app, "sidebar-threads-section").height).toBe(
        frameOf(app, "sidebar-topics-section").height,
      );
      await app.hover("id:thread-thread-normal-1");
      await app.waitFor("id:archive-thread-thread-normal-1");
      const normalArchiveBtn = frameOf(app, "archive-thread-thread-normal-1");
      expect(Math.abs(rightEdge(completedArchive.frame) - rightEdge(normalArchiveBtn)) <= 2).toBe(
        true,
      );

      // Expanding reveals completed child nested strictly inside Completed (N) label.
      await app.press(`id:${completedHeader.testID}`);
      await app.waitFor("id:thread-thread-completed-1");
      const completedChildNode = findNode((node) => node.testID === "thread-thread-completed-1")!;
      const completedChildTitle = firstTextNode(completedChildNode);
      if (completedChildTitle === null) {
        throw new Error("Completed child title node is missing");
      }
      expect(completedChildTitle.frame.x > completedLabel.frame.x).toBe(true);
      expect(completedChildNode.frame.y > completedHeader.frame.y).toBe(true);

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

  test("renders semantic Topic status instead of relative timestamps and collapses/expands THREADS (auto-expanding on search)", async () => {
    const app = await open("./sidebarHydration.fixture.tsx", {
      platform: "linux",
      width: 400,
      height: 800,
    });
    try {
      await app.waitFor("id:sidebar-topic-topic-1");
      await app.waitFor("id:sidebar-threads-section");
      await app.waitFor("id:thread-thread-normal-1");

      // Topic Lead rows show semantic live status (Running / Idle) instead of timestamps.
      await app.waitFor("id:topic-status-topic-1");
      await app.waitFor("id:topic-status-topic-2");
      expect(app.texts("id:topic-status-topic-1")).toContain("Running");
      expect(app.texts("id:topic-status-topic-2")).toContain("Idle");
      const status1 = frameOf(app, "topic-status-topic-1");
      const status2 = frameOf(app, "topic-status-topic-2");
      expect(Math.abs((status1.x + status1.width) - (status2.x + status2.width)) <= 2).toBe(true);
      expect(app.texts("id:sidebar-threads-toggle")).toEqual(["THREADS1"]);
      expect(app.texts()).toContain("THREADS");
      expect(app.texts()).toContain("1");
      // Confirm Topic Lead rows do not render a relative timestamp while the regular thread still does.
      const relativeTimeRe = /^\d+[mhd]$|^now$/;
      const topicRowTexts = [
        ...app.texts("id:sidebar-topic-topic-1"),
        ...app.texts("id:sidebar-topic-topic-2"),
        ...app.texts("id:topic-status-topic-1"),
        ...app.texts("id:topic-status-topic-2"),
      ];
      expect(topicRowTexts.some((t) => relativeTimeRe.test(t))).toBe(false);
      // Only the single non-Topic regular thread (topic-1 worker is running, both Topic Leads show status) has a relative timestamp.
      expect(app.texts().filter((t) => relativeTimeRe.test(t)).length).toBe(1);

      // Collapsing THREADS hides standalone threads; expanding shows them again.
      await app.press("id:sidebar-threads-toggle");
      expect(app.count("id:thread-thread-normal-1")).toBe(0);
      await app.press("id:sidebar-threads-toggle");
      await app.waitFor("id:thread-thread-normal-1");

      // Searching while THREADS is collapsed auto-expands matching standalone threads.
      await app.press("id:sidebar-threads-toggle");
      expect(app.count("id:thread-thread-normal-1")).toBe(0);
      await app.type("id:sidebar-search", "Normal");
      await app.waitFor("id:thread-thread-normal-1");
    } finally {
      app.dispose();
    }
  });
});
