import { describe, expect, open, test } from "nsh/test";

describe("Topic Overview Arena", () => {
  test("discovers the first Arena from new workers without reloading the rest of Overview", async () => {
    const app = await open("./topicOverviewWorkers.fixture.tsx", {
      platform: "linux",
      width: 1000,
      height: 870,
      host: { params: { discoverArena: true } },
    });
    try {
      const requests = () => app.texts("id:overview-events")[0]!.split(",").sort();
      expect(requests()).toEqual(["detail", "grants", "usage"]);
      expect(app.shows("id:arena-race")).toBe(false);
      await app.host.send("delegate");
      await app.waitFor("id:arena-entry-seq1");
      expect(app.texts("id:topic-overview-header").join(" ")).toContain("rev 1");
      expect(requests()).toEqual(["detail", "detail", "grants", "usage"]);
      await app.press("id:topic-tab-memory");
      expect(app.shows("role:progressbar[Loading]")).toBe(false);
    } finally {
      app.dispose();
    }
  });

  test("compares snapshots side by side, inspects the Worker and promotes one winner", async () => {
    const app = await open("./topicOverviewWorkers.fixture.tsx", { platform: "linux", width: 1000, height: 870 });
    try {
      await app.waitFor("id:arena-promote-seq1");
      const labels = app.texts();
      for (const label of ["Alpha", "Beta", "Passed", "Failed", "2 files", "+23", "-4", "Keeps dependencies stable"]) {
        expect(labels.includes(label)).toBe(true);
      }
      const left = app.layout("id:arena-entry-seq1")!;
      const right = app.layout("id:arena-entry-par1")!;
      expect(right.x).toBeGreaterThan(left.x);
      expect(right.y).toBe(left.y);
      await app.press("id:arena-inspect-seq1");
      await app.waitUntil(() => app.texts("id:overview-events").join("").includes("worker:th-w-seq1"));
      await app.press("id:arena-promote-seq1");
      await app.waitUntil(() => app.texts().includes("Winner"));
      expect(app.texts("id:overview-events").join("")).toContain("promote:env-overview-test:race:seq1");
      expect(app.texts().includes("Eliminated")).toBe(true);
      expect(app.shows("id:arena-promote-par1")).toBe(false);
    } finally {
      app.dispose();
    }
  });

  test("wraps comparisons on a narrow screen", async () => {
    const app = await open("./topicOverviewWorkers.fixture.tsx", { platform: "linux", width: 390, height: 890 });
    try {
      await app.waitFor("id:arena-entry-par1");
      const left = app.layout("id:arena-entry-seq1")!;
      const right = app.layout("id:arena-entry-par1")!;
      expect(right.y).toBeGreaterThan(left.y);
      expect(right.x + right.width).toBeLessThanOrEqual(390);
    } finally {
      app.dispose();
    }
  });
});
