import { describe, expect, open, test } from "nsh/test";

describe("TopicOverviewPage Workers List & Graph", () => {
  test("contains long titles, hides redundant completed pills/Inspect buttons, renders connected graph forks, and routes clicks", async () => {
    const app = await open("./topicOverviewWorkers.fixture.tsx", {
      platform: "linux",
      width: 960,
      height: 820,
    });
    try {
      // List view is default.
      await app.waitFor("id:topic-workers-list");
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

      // Real connector elements link Lead -> sequential wave -> parallel columns -> rail wave.
      expect(app.shows("id:topic-dag-connector-lead-spine")).toBe(true);
      expect(app.shows("id:topic-dag-connector-junction-1")).toBe(true);
      expect(app.shows("id:topic-dag-connector-junction-2")).toBe(true);
      expect(app.shows("id:topic-dag-connector-fork-2")).toBe(true);
      expect(app.shows("id:topic-dag-connector-junction-3")).toBe(true);
      expect(app.shows("id:topic-dag-connector-fork-3")).toBe(true);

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
      expect(dagBox).not.toBeNull();
      expect(leadNodeBox).not.toBeNull();
      expect(seqNodeBox).not.toBeNull();
      expect(par1Box).not.toBeNull();
      expect(par2Box).not.toBeNull();
      if (dagBox && leadNodeBox && seqNodeBox && par1Box && par2Box) {
        expect(leadNodeBox.x + leadNodeBox.width).toBeLessThanOrEqual(dagBox.x + dagBox.width + 1);
        expect(seqNodeBox.x + seqNodeBox.width).toBeLessThanOrEqual(dagBox.x + dagBox.width + 1);
        expect(par1Box.x + par1Box.width).toBeLessThanOrEqual(par2Box.x + 1);
        expect(par2Box.x + par2Box.width).toBeLessThanOrEqual(dagBox.x + dagBox.width + 1);
        // Parallel siblings sit on the same horizontal band.
        expect(Math.abs(par1Box.y - par2Box.y)).toBeLessThanOrEqual(2);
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
});
