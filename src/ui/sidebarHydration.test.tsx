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

  test("aligns sidebar left/right rails and omits the Completed shelf", async () => {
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

      const topicsSection = findNode((node) => node.testID === "sidebar-topics-section");
      const threadsSection = findNode((node) => node.testID === "sidebar-threads-section");
      const topicsRule = findNode((node) => node.testID === "sidebar-topics-rule");
      const threadsRule = findNode((node) => node.testID === "sidebar-threads-rule");
      if (topicsSection === null || threadsSection === null) {
        throw new Error("Region section headers are not on screen");
      }
      if (topicsRule === null || threadsRule === null) {
        throw new Error("Region hairline rules are not on screen");
      }
      // Completed shelf header, bulk archive button, and completed tree guide are gone.
      expect(
        findNode((node) => (node.testID ?? "").startsWith("sidebar-topic-completed-header-")),
      ).toBeNull();
      expect(
        findNode((node) => (node.testID ?? "").startsWith("sidebar-topic-archive-completed-")),
      ).toBeNull();
      expect(
        findNode((node) => (node.testID ?? "").startsWith("topic-completed-tree-guide-")),
      ).toBeNull();
      expect(app.texts().some((text) => text.startsWith("Completed ("))).toBe(false);
      // Completed child is hidden by default and childless topic has no expand/collapse chevron.
      expect(app.count("id:thread-thread-completed-1")).toBe(0);
      expect(app.count("id:thread-toggle-thread-lead-2")).toBe(0);
      expect(app.count("id:sidebar-topics-toggle")).toBe(0);
      expect(app.count("id:sidebar-threads-toggle")).toBe(0);
      const allTopicsBtn = frameOf(app, "sidebar-all-topics");
      const topicsLabel = firstTextNode(topicsSection);
      const threadsLabel = firstTextNode(threadsSection);
      const leadToggle = frameOf(app, "thread-toggle-thread-lead-1");
      const workerGuide = frameOf(app, "topic-tree-guide-thread-worker-1");
      const leadTitle = firstTextNode(findNode((node) => node.testID === "sidebar-topic-topic-1")!);
      const emptyLeadNode = findNode((node) => node.testID === "sidebar-topic-topic-2")!;
      const emptyLeadTitle = firstTextNode(emptyLeadNode);
      const multiProjectMarker = frameOf(app, "sidebar-topic-projects-topic-2");
      const activeChildNode = findNode((node) => node.testID === "thread-thread-worker-1")!;
      const activeChildTitle = firstTextNode(activeChildNode);
      if (
        topicsLabel === null ||
        threadsLabel === null ||
        leadTitle === null ||
        emptyLeadTitle === null ||
        activeChildTitle === null
      ) {
        throw new Error("Expected title nodes are missing");
      }

      // Strict left-to-right hierarchy: TOPICS label === THREADS label === Lead toggle < tree guide < Lead & active child titles.
      expect(topicsLabel.frame.x).toBe(leadToggle.x);
      expect(threadsLabel.frame.x).toBe(topicsLabel.frame.x);
      expect(Math.abs(workerGuide.x - (leadToggle.x + leadToggle.width / 2)) <= 1).toBe(true);
      expect(workerGuide.width).toBe(1);
      // Hairline rules span strictly between region labels and right-side actions.
      expect(topicsRule.frame.height).toBe(1);
      expect(topicsRule.frame.x >= rightEdge(topicsLabel.frame)).toBe(true);
      expect(rightEdge(topicsRule.frame) <= allTopicsBtn.x).toBe(true);
      expect(threadsRule.frame.height).toBe(1);
      expect(threadsRule.frame.x >= rightEdge(threadsLabel.frame)).toBe(true);
      expect(rightEdge(threadsRule.frame) <= rightEdge(allTopicsBtn)).toBe(true);
      expect(leadTitle.frame.x).toBe(activeChildTitle.frame.x);
      // Childless multi-project Topic Lead keeps its title aligned with Lead & active child titles, with badge after the title.
      expect(emptyLeadTitle.frame.x).toBe(leadTitle.frame.x);
      expect(multiProjectMarker.x >= emptyLeadTitle.frame.x + emptyLeadTitle.frame.width).toBe(true);
    } finally {
      app.dispose();
    }
  });

  test("temporarily shows a selected completed child under its Topic and hides it when navigating away", async () => {
    const app = await open("./sidebarHydration.fixture.tsx", {
      platform: "linux",
      width: 400,
      height: 800,
    });
    try {
      await app.waitFor("id:sidebar-topic-topic-1");
      await app.waitFor("id:thread-thread-worker-1");
      expect(app.count("id:thread-thread-completed-1")).toBe(0);
      expect(app.texts().some((text) => text.startsWith("Completed ("))).toBe(false);

      // Selecting the completed child shows just that row under its Topic.
      await app.press("id:open-completed-thread");
      await app.waitFor("id:thread-thread-completed-1");
      expect(app.texts("id:active-thread")).toContain("thread-completed-1");
      const leadFrame = frameOf(app, "sidebar-topic-topic-1");
      const completedChildFrame = frameOf(app, "thread-thread-completed-1");
      expect(completedChildFrame.y > leadFrame.y).toBe(true);
      expect(app.texts().some((text) => text.startsWith("Completed ("))).toBe(false);

      // Navigating away hides the completed child again.
      await app.press("id:open-normal-thread");
      await app.waitUntil(() => app.texts("id:active-thread").includes("thread-normal-1"));
      expect(app.count("id:thread-thread-completed-1")).toBe(0);
    } finally {
      app.dispose();
    }
  });

  test("renders semantic Topic status instead of relative timestamps and non-collapsible TOPICS/THREADS region rules", async () => {
    const app = await open("./sidebarHydration.fixture.tsx", {
      platform: "linux",
      width: 400,
      height: 800,
    });
    try {
      await app.waitFor("id:sidebar-topic-topic-1");
      await app.waitFor("id:sidebar-topics-rule");
      await app.waitFor("id:sidebar-threads-section");
      await app.waitFor("id:sidebar-threads-rule");
      await app.waitFor("id:thread-thread-normal-1");

      // Topic Lead rows show semantic live status (elapsed runtime / Idle) instead of relative timestamps.
      await app.waitFor("id:topic-status-topic-1");
      await app.waitFor("id:topic-elapsed-topic-1");
      await app.waitFor("id:topic-status-topic-2");
      expect(app.texts("id:topic-elapsed-topic-1").some((t) => /^\d+s$/.test(t))).toBe(true);
      expect(app.texts("id:topic-status-topic-2")).toContain("Idle");
      const status1 = frameOf(app, "topic-status-topic-1");
      const status2 = frameOf(app, "topic-status-topic-2");
      expect(Math.abs((status1.x + status1.width) - (status2.x + status2.width)) <= 2).toBe(true);
      expect(app.count("id:sidebar-topics-toggle")).toBe(0);
      expect(app.count("id:sidebar-threads-toggle")).toBe(0);
      expect(app.texts()).toContain("TOPICS · 2");
      expect(app.texts()).toContain("THREADS · 1");
      expect(app.texts("id:sidebar-threads-section")).toEqual(["THREADS · 1"]);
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

      // Searching keeps matching standalone threads visible directly under THREADS.
      await app.type("id:sidebar-search", "Normal");
      await app.waitFor("id:thread-thread-normal-1");
    } finally {
      app.dispose();
    }
  });

  test("hides the Topic tree guide in selection mode", async () => {
    const app = await open("./sidebarHydration.fixture.tsx", {
      platform: "linux",
      width: 400,
      height: 800,
    });
    try {
      await app.waitFor("id:sidebar-topic-topic-1");
      await app.waitFor("id:topic-tree-guide-thread-worker-1");

      await app.press("id:sidebar-project-scope");
      await app.waitFor("id:sidebar-scope-select-mode");
      await app.press("id:sidebar-scope-select-mode");

      expect(app.count("id:topic-tree-guide-thread-worker-1")).toBe(0);
    } finally {
      app.dispose();
    }
  });

  test("toggles Topic auto-advance Pause on hover and keeps Resume persistently visible when paused without navigating", async () => {
    const app = await open("./sidebarHydration.fixture.tsx", {
      platform: "linux",
      width: 400,
      height: 800,
    });
    try {
      await app.waitFor("id:sidebar-topic-topic-1");
      await app.waitFor("id:sidebar-topic-topic-2");
      await app.waitFor("id:thread-thread-normal-1");

      // Select a regular thread so we can prove Pause/Resume never steals navigation.
      await app.press("id:open-normal-thread");
      await app.waitUntil(() => app.texts("id:active-thread").includes("thread-normal-1"));

      // Active topics hide Pause until hovered.
      expect(app.count("id:topic-pause-toggle-topic-1")).toBe(0);
      expect(app.count("id:topic-pause-toggle-topic-2")).toBe(0);

      // Pause active idle Topic (topic-2) from hover action bar.
      await app.hover("id:sidebar-topic-topic-2");
      await app.waitFor("id:topic-pause-toggle-topic-2");
      await app.press("id:topic-pause-toggle-topic-2");
      await app.waitUntil(() => {
        const raw = app.texts("id:dispatched-commands")[0] ?? "[]";
        const cmds = JSON.parse(raw) as Array<Record<string, unknown>>;
        return cmds.some(
          (c) =>
            c.type === "topicUpdate" &&
            c.topicId === "topic-2" &&
            c.expectedRevision === 1 &&
            c.automationPaused === true,
        );
      });
      expect(app.texts("id:active-thread")).toContain("thread-normal-1");

      // After leaving hover, paused idle Topic keeps persistent Resume ("Paused") button visible.
      await app.hover("id:thread-thread-normal-1");
      await app.waitFor("id:topic-pause-toggle-topic-2");
      expect(app.texts("id:topic-pause-toggle-topic-2")).toContain("Paused");
      const idleResumeAtRest = frameOf(app, "topic-pause-toggle-topic-2");

      // Hovering paused idle Topic keeps Resume in the exact same right-most slot, with Archive/Pin to its left.
      await app.hover("id:sidebar-topic-topic-2");
      await app.waitFor("id:archive-topic-topic-2");
      const idleResumeHovered = frameOf(app, "topic-pause-toggle-topic-2");
      const idleArchiveHovered = frameOf(app, "archive-topic-topic-2");
      const idlePinHovered = frameOf(app, "pin-thread-thread-lead-2");
      expect(idleResumeHovered).toEqual(idleResumeAtRest);
      expect(idleArchiveHovered.x + idleArchiveHovered.width <= idleResumeHovered.x).toBe(true);
      expect(idlePinHovered.x + idlePinHovered.width <= idleResumeHovered.x).toBe(true);

      // Pause active running Topic (topic-1) from hover action bar and verify Running + persistent Resume coexist.
      await app.hover("id:sidebar-topic-topic-1");
      await app.waitFor("id:topic-pause-toggle-topic-1");
      await app.press("id:topic-pause-toggle-topic-1");
      await app.waitUntil(() => {
        const raw = app.texts("id:dispatched-commands")[0] ?? "[]";
        const cmds = JSON.parse(raw) as Array<Record<string, unknown>>;
        return cmds.some(
          (c) =>
            c.type === "topicUpdate" &&
            c.topicId === "topic-1" &&
            c.expectedRevision === 1 &&
            c.automationPaused === true,
        );
      });
      await app.hover("id:thread-thread-normal-1");
      await app.waitFor("id:topic-pause-toggle-topic-1");
      await app.waitFor("id:topic-status-topic-1");
      await app.waitFor("id:topic-elapsed-topic-1");
      expect(app.texts("id:topic-elapsed-topic-1").some((t) => /^\d+s$/.test(t))).toBe(true);
      expect(app.texts("id:active-thread")).toContain("thread-normal-1");
      const runningResumeAtRest = frameOf(app, "topic-pause-toggle-topic-1");

      // Hovering paused running Topic keeps Resume pinned at its resting frame, never replaced by Archive.
      await app.hover("id:sidebar-topic-topic-1");
      await app.waitFor("id:archive-topic-topic-1");
      const runningResumeHovered = frameOf(app, "topic-pause-toggle-topic-1");
      const runningArchiveHovered = frameOf(app, "archive-topic-topic-1");
      expect(runningResumeHovered).toEqual(runningResumeAtRest);
      expect(runningArchiveHovered.x + runningArchiveHovered.width <= runningResumeHovered.x).toBe(true);
      await app.hover("id:thread-thread-normal-1");

      // Clicking persistent Resume on topic-2 without hovering resumes with updated expectedRevision (2).
      await app.press("id:topic-pause-toggle-topic-2");
      await app.waitUntil(() => {
        const raw = app.texts("id:dispatched-commands")[0] ?? "[]";
        const cmds = JSON.parse(raw) as Array<Record<string, unknown>>;
        return cmds.some(
          (c) =>
            c.type === "topicUpdate" &&
            c.topicId === "topic-2" &&
            c.expectedRevision === 2 &&
            c.automationPaused === false,
        );
      });
      expect(app.texts("id:active-thread")).toContain("thread-normal-1");
      await app.waitFor("id:topic-status-topic-2");
      expect(app.texts("id:topic-status-topic-2")).toContain("Idle");
    } finally {
      app.dispose();
    }
  });

  test("clicking the C-Gear brand mark in the header navigates to the home radar page", async () => {
    const app = await open("./sidebarHydration.fixture.tsx", {
      platform: "linux",
      width: 400,
      height: 800,
    });
    try {
      await app.waitFor("id:sidebar-cgear-home");
      expect(app.texts("id:active-page")).toContain("chat");
      await app.press("id:sidebar-cgear-home");
      await app.waitUntil(() => app.texts("id:active-page").includes("home"));
    } finally {
      app.dispose();
    }
  });

  test("Archived dock sizes to one thread, caps a live update to 46 and collapses", async () => {
    const app = await open("./sidebarHydration.fixture.tsx", {
      platform: "linux",
      width: 400,
      height: 800,
    });
    try {
      const header = "id:sidebar-archived-header";
      const list = "id:sidebar-archived-scroll";
      await app.waitFor("id:thread-thread-normal-1");
      await app.press("id:set-archives-1");
      expect(app.count(list)).toBe(0);
      await app.press(header);
      expect(app.layout(list)?.height).toBe(50);
      await app.waitFor("id:thread-archived-00");
      await app.press("id:set-archives-46");
      expect(app.texts("id:sidebar-archived-count")).toContain("46");
      expect(app.layout(list)?.height).toBe(220);
      await app.scroll(list, 2200);
      await app.waitFor("id:thread-archived-45");
      await app.press("id:set-archives-1");
      expect(app.layout(list)?.height).toBe(50);
      await app.waitFor("id:thread-archived-00");
      await app.press(header);
      expect(app.count(list)).toBe(0);
    } finally {
      app.dispose();
    }
  });

  test("archiving a regular thread shows an Undo toast that restores it", async () => {
    const app = await open("./sidebarHydration.fixture.tsx", {
      platform: "linux",
      width: 400,
      height: 800,
    });
    try {
      await app.waitFor("id:thread-thread-normal-1");
      await app.hover("id:thread-thread-normal-1");
      await app.waitFor("id:archive-thread-thread-normal-1");
      await app.press("id:archive-thread-thread-normal-1");

      await app.waitUntil(() => {
        const raw = app.texts("id:dispatched-commands")[0] ?? "[]";
        const cmds = JSON.parse(raw) as Array<Record<string, unknown>>;
        return cmds.some((c) => c.type === "threadArchive" && c.threadId === "thread-normal-1");
      });

      await app.waitUntil(() =>
        app.texts().some((text) => text.includes("Archived") && text.includes("Normal thread")),
      );
      await app.waitFor("Undo");
      await app.press("Undo");

      await app.waitUntil(() => {
        const raw = app.texts("id:dispatched-commands")[0] ?? "[]";
        const cmds = JSON.parse(raw) as Array<Record<string, unknown>>;
        return cmds.some((c) => c.type === "threadUnarchive" && c.threadId === "thread-normal-1");
      });
    } finally {
      app.dispose();
    }
  });
});
