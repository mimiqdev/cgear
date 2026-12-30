import { describe, expect, open, test } from "nsh/test";

import { getCGearClusterHitBounds, resolveCGearClusterHandler } from "./CGearHexField";

describe("CGearHexField geometry and handlers", () => {
  test("defines three non-overlapping cluster hit regions inside the 600x300 radar field", () => {
    const regions = getCGearClusterHitBounds();
    expect(regions.map((r) => r.key)).toEqual(["needs", "running", "servers"]);

    for (const region of regions) {
      expect(region.width).toBeGreaterThan(80);
      expect(region.height).toBeGreaterThan(80);
      expect(region.left).toBeGreaterThanOrEqual(0);
      expect(region.top).toBeGreaterThanOrEqual(0);
      expect(region.left + region.width).toBeLessThanOrEqual(600);
      expect(region.top + region.height).toBeLessThanOrEqual(300);
    }

    for (let i = 0; i < regions.length; i += 1) {
      for (let j = i + 1; j < regions.length; j += 1) {
        const a = regions[i]!;
        const b = regions[j]!;
        const overlapsX = a.left < b.left + b.width && a.left + a.width > b.left;
        const overlapsY = a.top < b.top + b.height && a.top + a.height > b.top;
        expect(overlapsX && overlapsY).toBe(false);
      }
    }
  });

  test("maps each cluster key to its dedicated callback", () => {
    const calls: string[] = [];
    const handlers = {
      onOpenNeedsYou: () => calls.push("needs"),
      onOpenRunning: () => calls.push("running"),
      onOpenServers: () => calls.push("servers"),
    };
    resolveCGearClusterHandler("needs", handlers)?.();
    resolveCGearClusterHandler("running", handlers)?.();
    resolveCGearClusterHandler("servers", handlers)?.();
    expect(calls).toEqual(["needs", "running", "servers"]);
  });

  test("fires callbacks on all three clusters and callouts even at zero counts, and disables them in quiet mode", async () => {
    const app = await open("./cgearHexField.fixture.tsx", {
      platform: "linux",
      width: 800,
      height: 500,
    });
    try {
      await app.waitFor("id:cgear-hex-field");
      await app.waitFor("id:cgear-callout-needs");
      await app.waitFor("id:cgear-callout-running");
      await app.waitFor("id:cgear-callout-servers");

      expect(app.texts("id:cgear-callout-needs").join(" ")).toContain("NEEDS YOU · 0");
      expect(app.texts("id:cgear-callout-running").join(" ")).toContain("RUNNING · 0");
      expect(app.texts("id:cgear-callout-servers").join(" ")).toContain("SERVERS · 1");

      await app.press("id:cgear-callout-needs");
      await app.press("id:cgear-callout-running");
      await app.press("id:cgear-callout-servers");
      await app.press("id:cgear-cluster-needs");
      await app.press("id:cgear-cluster-running");
      await app.press("id:cgear-cluster-servers");

      await app.waitUntil(
        () => app.texts("id:hex-events")[0] === JSON.stringify(["needs", "running", "servers", "needs", "running", "servers"]),
      );

      await app.press("id:hex-toggle-quiet");
      await app.waitUntil(() => app.count("id:cgear-callout-needs") === 0);
      expect(app.count("id:cgear-callout-running")).toBe(0);
      expect(app.count("id:cgear-callout-servers")).toBe(0);
      expect(app.count("id:cgear-cluster-needs")).toBe(0);
      expect(app.count("id:cgear-cluster-running")).toBe(0);
      expect(app.count("id:cgear-cluster-servers")).toBe(0);
    } finally {
      app.dispose();
    }
  });
});
