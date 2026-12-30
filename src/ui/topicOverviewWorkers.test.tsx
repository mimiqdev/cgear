import { describe, expect, open, test } from "nsh/test";

describe("TopicOverviewPage Workers List & Graph", () => {
  test("contains long titles, hides redundant completed pills/Inspect buttons, renders aligned connected graph forks, and routes clicks", async () => {
    const app = await open("./topicOverviewWorkers.fixture.tsx", {
      platform: "linux",
      width: 960,
      height: 920,
    });
    try {
      // Switch to Workers & Usage tab first.
      await app.waitFor("id:topic-tab-workers");
      await app.press("id:topic-tab-workers");
      // List view is default; active/attention workers show immediately, historical completed are collapsible.
      await app.waitFor("id:topic-workers-list");
      expect(app.shows("id:topic-workers-active-list")).toBe(true);
      expect(app.shows("id:topic-workers-completed-toggle")).toBe(true);
      expect(app.shows("id:topic-worker-row-th-w-seq1")).toBe(false);
      await app.press("id:topic-workers-completed-toggle");
      await app.waitFor("id:topic-worker-row-th-w-seq1");
      const listBox = app.layout("id:topic-workers-list");
      const seqRowBox = app.layout("id:topic-worker-row-th-w-seq1");
      expect(listBox).not.toBeNull();
      expect(seqRowBox).not.toBeNull();
      if (listBox && seqRowBox) {
        expect(seqRowBox.x + seqRowBox.width).toBeLessThanOrEqual(listBox.x + listBox.width + 1);
      }

      // Redundant "completed" pills and per-row "Inspect" buttons are removed.
      const listTexts = app.texts("id:topic-workers-list");
      expect(listTexts.some((t) => /\bcompleted\b/i.test(t))).toBe(false);
      expect(listTexts.some((t) => /\bInspect\b/.test(t))).toBe(false);
      expect(listTexts.some((t) => t.includes("completed · completed"))).toBe(false);
      expect(listTexts.some((t) => t.includes("running"))).toBe(true);
      expect(listTexts.some((t) => t.includes("failed"))).toBe(true);
      expect(listTexts.some((t) => t.includes("Needs You (1)"))).toBe(true);
      // Multi-repo project tags remain visible; generic "worker" role is hidden on seq1.
      expect(listTexts.some((t) => t.includes("cgear-web"))).toBe(true);
      expect(listTexts.some((t) => t.includes("cgear-api"))).toBe(true);
      expect(app.texts("id:topic-worker-row-th-w-seq1").some((t) => /\bworker\b/i.test(t))).toBe(false);

      // Clicking a flat list row opens its worker thread.
      await app.press("id:topic-worker-row-th-w-seq1");
      await app.waitUntil(() => app.texts("id:overview-events")[0]?.includes("worker:th-w-seq1"));

      // Switch to Graph view.
      await app.press("id:topic-workers-view-dag");
      await app.waitFor("id:topic-workers-dag");

      // Real connector elements link Lead -> sequential -> 2-col -> 3-col -> 4-item rail wave.
      expect(app.shows("id:topic-dag-connector-lead-spine")).toBe(true);
      expect(app.shows("id:topic-dag-connector-junction-1")).toBe(true);
      expect(app.shows("id:topic-dag-connector-junction-2")).toBe(true);
      expect(app.shows("id:topic-dag-connector-fork-2")).toBe(true);
      expect(app.shows("id:topic-dag-connector-junction-3")).toBe(true);
      expect(app.shows("id:topic-dag-connector-fork-3")).toBe(true);
      expect(app.shows("id:topic-dag-connector-junction-4")).toBe(true);
      expect(app.shows("id:topic-dag-connector-fork-4")).toBe(true);

      // Verify zero-gap continuous spine and exact elbow-to-fork alignment.
      const leadSpine = app.layout("id:topic-dag-connector-lead-spine");
      const spine1 = app.layout("id:topic-dag-connector-spine-1");
      const dot1 = app.layout("id:topic-dag-connector-dot-1");
      const spine2 = app.layout("id:topic-dag-connector-spine-2");
      const dot2 = app.layout("id:topic-dag-connector-dot-2");
      const elbow2 = app.layout("id:topic-dag-connector-elbow-2");
      const forkBar2 = app.layout("id:topic-dag-connector-fork-bar-2");
      const elbow3 = app.layout("id:topic-dag-connector-elbow-3");
      const forkBar3 = app.layout("id:topic-dag-connector-fork-bar-3");
      const spine4 = app.layout("id:topic-dag-connector-spine-4");
      const elbow4 = app.layout("id:topic-dag-connector-elbow-4");
      const railArm4 = app.layout("id:topic-dag-connector-rail-arm-4");
      expect(leadSpine).not.toBeNull();
      expect(spine1 && dot1 && spine2 && dot2 && elbow2 && forkBar2).toBeTruthy();
      expect(elbow3 && forkBar3 && spine4 && elbow4 && railArm4).toBeTruthy();
      if (
        leadSpine &&
        spine1 &&
        dot1 &&
        spine2 &&
        dot2 &&
        elbow2 &&
        forkBar2 &&
        elbow3 &&
        forkBar3 &&
        spine4 &&
        elbow4 &&
        railArm4
      ) {
        // Spine bridges Lead straight into the first worker group and runs continuously through every dot.
        expect(Math.abs(leadSpine.y + leadSpine.height - spine1.y)).toBeLessThanOrEqual(0.5);
        expect(spine1.y).toBeLessThanOrEqual(dot1.y);
        expect(spine1.y + spine1.height).toBeGreaterThanOrEqual(dot1.y + dot1.height);
        expect(spine2.y).toBeLessThanOrEqual(dot2.y);
        expect(spine2.y + spine2.height).toBeGreaterThanOrEqual(dot2.y + dot2.height);
        // Elbow and parallel fork bar share the exact same Y coordinate and touch horizontally.
        expect(elbow2.y).toBe(forkBar2.y);
        expect(Math.abs(elbow2.x + elbow2.width - forkBar2.x)).toBeLessThanOrEqual(0.5);
        expect(elbow3.y).toBe(forkBar3.y);
        expect(Math.abs(elbow3.x + elbow3.width - forkBar3.x)).toBeLessThanOrEqual(0.5);
        // Rail wave arm aligns with elbow and last spine terminates flush at elbow bottom.
        expect(elbow4.y).toBe(railArm4.y);
        expect(Math.abs(elbow4.x + elbow4.width - railArm4.x)).toBeLessThanOrEqual(0.5);
        expect(spine4.y + spine4.height).toBe(elbow4.y + elbow4.height);
      }

      // No repetitive WAVE headers or completed badges in Graph view.
      const dagTexts = app.texts("id:topic-workers-dag");
      expect(dagTexts.some((t) => /\bWAVE\s+\d+\b/i.test(t))).toBe(false);
      expect(dagTexts.some((t) => /\bCOORDINATOR\b/i.test(t))).toBe(false);
      expect(dagTexts.some((t) => /\bcompleted\b/i.test(t))).toBe(false);
      expect(dagTexts.some((t) => t.includes("running"))).toBe(true);
      expect(dagTexts.some((t) => t.includes("failed"))).toBe(true);
      expect(dagTexts.some((t) => t.includes("Needs You (1)"))).toBe(true);

      // Long titles stay strictly inside the Graph container and parallel sibling columns.
      const dagBox = app.layout("id:topic-workers-dag");
      const leadNodeBox = app.layout("id:topic-dag-node-th-lead");
      const seqNodeBox = app.layout("id:topic-dag-node-th-w-seq1");
      const par1Box = app.layout("id:topic-dag-node-th-w-par1");
      const par2Box = app.layout("id:topic-dag-node-th-w-par2");
      const c1Box = app.layout("id:topic-dag-node-th-w-c1");
      const c2Box = app.layout("id:topic-dag-node-th-w-c2");
      const c3Box = app.layout("id:topic-dag-node-th-w-c3");
      expect(dagBox && leadNodeBox && seqNodeBox && par1Box && par2Box).toBeTruthy();
      expect(c1Box && c2Box && c3Box).toBeTruthy();
      if (dagBox && leadNodeBox && seqNodeBox && par1Box && par2Box && c1Box && c2Box && c3Box) {
        expect(leadNodeBox.x + leadNodeBox.width).toBeLessThanOrEqual(dagBox.x + dagBox.width + 1);
        expect(seqNodeBox.x + seqNodeBox.width).toBeLessThanOrEqual(dagBox.x + dagBox.width + 1);
        expect(par1Box.x + par1Box.width).toBeLessThanOrEqual(par2Box.x + 1);
        expect(par2Box.x + par2Box.width).toBeLessThanOrEqual(dagBox.x + dagBox.width + 1);
        expect(Math.abs(par1Box.y - par2Box.y)).toBeLessThanOrEqual(2);
        // 3-column wave sits side-by-side at 960px desktop width.
        expect(c1Box.x + c1Box.width).toBeLessThanOrEqual(c2Box.x + 1);
        expect(c2Box.x + c2Box.width).toBeLessThanOrEqual(c3Box.x + 1);
        expect(c3Box.x + c3Box.width).toBeLessThanOrEqual(dagBox.x + dagBox.width + 1);
        expect(Math.abs(c1Box.y - c3Box.y)).toBeLessThanOrEqual(2);
      }

      // Rail wave (4+ parallel workers) stacks vertically and stays inside dagBox.
      const r1Box = app.layout("id:topic-dag-node-th-w-r1");
      const r4Box = app.layout("id:topic-dag-node-th-w-r4");
      expect(r1Box).not.toBeNull();
      expect(r4Box).not.toBeNull();
      if (dagBox && r1Box && r4Box) {
        expect(r1Box.x + r1Box.width).toBeLessThanOrEqual(dagBox.x + dagBox.width + 1);
        expect(r4Box.x + r4Box.width).toBeLessThanOrEqual(dagBox.x + dagBox.width + 1);
        expect(r4Box.y).toBeGreaterThan(r1Box.y);
      }

      // Clicking Graph Lead node navigates back to chat; clicking Worker node opens worker thread.
      await app.press("id:topic-dag-node-th-lead");
      await app.waitUntil(() => app.texts("id:overview-events")[0]?.includes("lead"));
      await app.press("id:topic-dag-node-th-w-par2");
      await app.waitUntil(() => app.texts("id:overview-events")[0]?.includes("worker:th-w-par2"));
    } finally {
      app.dispose();
    }
  });

  for (const width of [390, 480]) {
    test(`stacks parallel waves vertically with readable titles and unclipped Needs You badge at ${width}px`, async () => {
      const app = await open("./topicOverviewWorkers.fixture.tsx", {
        platform: "linux",
        width,
        height: 920,
      });
      try {
        await app.waitFor("id:topic-tab-workers");
        await app.press("id:topic-tab-workers");
        await app.press("id:topic-workers-view-dag");
        await app.waitFor("id:topic-workers-dag");

        const dagBox = app.layout("id:topic-workers-dag");
        const par1Box = app.layout("id:topic-dag-node-th-w-par1");
        const par2Box = app.layout("id:topic-dag-node-th-w-par2");
        const par1Title = app.layout("id:topic-dag-node-title-th-w-par1");
        const par2Title = app.layout("id:topic-dag-node-title-th-w-par2");
        const par2Badge = app.layout("id:topic-dag-node-badge-th-w-par2");
        const c1Box = app.layout("id:topic-dag-node-th-w-c1");
        const c2Box = app.layout("id:topic-dag-node-th-w-c2");
        const c1Title = app.layout("id:topic-dag-node-title-th-w-c1");

        expect(dagBox && par1Box && par2Box && par1Title && par2Title && par2Badge).toBeTruthy();
        expect(c1Box && c2Box && c1Title).toBeTruthy();
        if (
          dagBox &&
          par1Box &&
          par2Box &&
          par1Title &&
          par2Title &&
          par2Badge &&
          c1Box &&
          c2Box &&
          c1Title
        ) {
          // Parallel 2-sibling and 3-sibling waves fall back to vertical rail layout.
          expect(par2Box.y).toBeGreaterThan(par1Box.y);
          expect(c2Box.y).toBeGreaterThan(c1Box.y);

          // Every parallel worker title stays readable (> 40px wide).
          expect(par1Title.width).toBeGreaterThan(40);
          expect(par2Title.width).toBeGreaterThan(40);
          expect(c1Title.width).toBeGreaterThan(40);

          // Needs You badge is never clipped inside its node or the DAG container.
          expect(par2Badge.width).toBeGreaterThan(40);
          expect(par2Badge.x + par2Badge.width).toBeLessThanOrEqual(par2Box.x + par2Box.width + 1);
          expect(par2Badge.x + par2Badge.width).toBeLessThanOrEqual(dagBox.x + dagBox.width + 1);
        }

        // Rail connector aligns flush with main elbow on narrow viewports too.
        const elbow2 = app.layout("id:topic-dag-connector-elbow-2");
        const railArm2 = app.layout("id:topic-dag-connector-rail-arm-2");
        expect(elbow2 && railArm2).toBeTruthy();
        if (elbow2 && railArm2) {
          expect(elbow2.y).toBe(railArm2.y);
          expect(Math.abs(elbow2.x + elbow2.width - railArm2.x)).toBeLessThanOrEqual(0.5);
        }
      } finally {
        app.dispose();
      }
    });
  }
});
